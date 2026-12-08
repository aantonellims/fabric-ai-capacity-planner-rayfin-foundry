import { describe, expect, it } from 'vitest';

import { CapacityBaselineSchema, type CapacityBaseline } from '@/lib/advisor/contracts';
import { SENSITIVITY_SWING, getSku } from '@/lib/planner/constants';
import { formatPct } from '@/lib/planner/format';

import { OUTLIER_PCT, aggregateBaseline, windowAt } from './aggregate';
import { DEFAULT_DAY_CHOICE, MATERIAL_SPIKE_SHARE_PCT, loadProfile, readDays, readingSpikes, type DayChoice } from './days';
import { syntheticTimepoints } from './fixtures/synthetic';
import type { Timepoint } from './types';

/**
 * The readings above 500% of the size are left out of the hourly figures (they are what a capacity is billed when it is
 * paused, booked at one timepoint). Here their consumption is counted, and the share of the days' consumption they hold is
 * worked out; both are checked against an independent calculation from the raw readings, on synthetic data, so the
 * arithmetic of the baseline is shown to be right without a real capacity.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A Monday. */
const START = Date.UTC(2026, 0, 5, 0, 0, 0);
const F4 = 120;
const CUS = 4;

const flat = (value: number) => Array<number>(24).fill(value);
const ramp = Array.from({ length: 24 }, (_, hour) => 10 + hour);

/** A reading of `days` days from START, on UTC, on an F4, made from `points`. */
function readingOf(points: Timepoint[], days = 14): CapacityBaseline {
  const now = new Date(START + days * DAY + 30 * 60_000);
  return aggregateBaseline({
    timepoints: points,
    window: windowAt(now.getTime(), days, 0),
    source: 'fuam',
    capacityId: 'cap-1',
    capacityName: 'Capacity One',
    sku: getSku('F4'),
    now,
    newestMs: START + days * DAY - 30_000,
  });
}

const spikeAt = (day: number, hour: number, minute: number, pct: number) => ({ t: START + day * DAY + hour * HOUR + minute * 60_000, pct });
const withSpikes = (points: Timepoint[], spikes: { t: number; pct: number }[]): Timepoint[] =>
  points.map((point) => {
    const spike = spikes.find((s) => s.t === point.t);
    return spike ? { ...point, backgroundPct: spike.pct * 0.9, interactivePct: spike.pct * 0.1 } : point;
  });

/** The CU-seconds of a reading, from the share it states and the size it was read on. */
const cuSeconds = (point: Timepoint) => ((point.backgroundPct + point.interactivePct) / 100) * (point.skuCuSeconds ?? F4);
const isSpike = (point: Timepoint) => point.backgroundPct + point.interactivePct > OUTLIER_PCT;
const dayOf = (point: Timepoint) => Math.floor((point.t - START) / DAY);

/** Type 7 quantile, as the planner takes the busy day. */
function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const position = 0.95 * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] * (1 - (position - lower)) + sorted[upper] * (position - lower);
}
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

const WORKING: number[] = [0, 1, 2, 3, 4, 7, 8, 9, 10, 11]; // Mon 5 to Fri 9 and Mon 12 to Fri 16 January: day indexes from START
const everyDay = (): DayChoice => ({ mode: 'average', average: 'every', one: null });
const kept = (choice: DayChoice = DEFAULT_DAY_CHOICE): DayChoice => ({ ...choice, spikes: 'kept' });

/** Fourteen days of the ramp, with a few spikes of very different sizes on four days (one on a weekend). */
const SPIKES = [spikeAt(1, 23, 30, 8_000), spikeAt(3, 12, 0, 2_000), spikeAt(8, 6, 30, 15_000), spikeAt(5, 14, 0, 3_000), spikeAt(8, 22, 0, 700)];
const base = () => syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: ramp, skuCuSeconds: F4 });

describe('the spikes the hourly figures leave out', () => {
  it('are recorded for the hour they were read in, as what they would add to that hour’s average, on the scale of the hours', () => {
    const reading = readingOf(withSpikes(base(), [spikeAt(2, 5, 10, 6_000)]));
    const cells = reading.hourlyCells!;
    const cell = 2 * 24 + 5;
    // 6,000% of one timepoint, spread over the 120 timepoints of the hour: 50 points.
    expect(cells.spikes![cell]).toBe(50);
    expect(cells.spikeCount![cell]).toBe(1);
    expect(cells.spikes!.filter((value) => value > 0)).toHaveLength(1);
    expect(cells.spikeCount!.reduce((a, b) => a + b, 0)).toBe(reading.quality.outliersExcluded);
    // The hour's own average is what it was without the spike: the spike is left out of it.
    expect(cells.values[cell]).toBeCloseTo(ramp[5] * (119 / 120) + 0, 1);
    expect(CapacityBaselineSchema.safeParse(reading).success).toBe(true);
  });

  it('are converted to the current size, like every reading: a spike read on a size half as big counts half as much', () => {
    const points = withSpikes(base(), [spikeAt(2, 5, 10, 6_000)]).map((point) => (point.t === spikeAt(2, 5, 10, 0).t ? { ...point, skuCuSeconds: F4 / 2 } : point));
    expect(readingOf(points).hourlyCells!.spikes![2 * 24 + 5]).toBe(25);
  });

  it('add up in an hour, and a reading right at the limit is not one', () => {
    const points = withSpikes(base(), [spikeAt(0, 9, 0, 1_200), spikeAt(0, 9, 5, 2_400), spikeAt(0, 9, 10, OUTLIER_PCT)]);
    const cells = readingOf(points).hourlyCells!;
    expect(cells.spikeCount![9]).toBe(2);
    expect(cells.spikes![9]).toBe(30);
  });

  it('are none in a reading without any: the arrays are all zero, and old readings without them still work', () => {
    const reading = readingOf(base());
    expect(reading.hourlyCells!.spikes!.every((value) => value === 0)).toBe(true);
    const old: CapacityBaseline = { ...reading, hourlyCells: { startMs: reading.hourlyCells!.startMs, values: reading.hourlyCells!.values } };
    expect(readDays(old)[0].spikes).toEqual(flat(0));
    expect(loadProfile(old, DEFAULT_DAY_CHOICE).spikes).toBeNull();
    expect(readingSpikes(old)).toBeNull();
  });

  it('are carried by each day, hour by hour', () => {
    const days = readDays(readingOf(withSpikes(base(), SPIKES)));
    expect(days[1].spikeCount[23]).toBe(1);
    expect(days[1].spikes[23]).toBeCloseTo(8_000 / 120, 3);
    expect(days[8].spikeCount[6]).toBe(1);
    expect(days[8].spikeCount[22]).toBe(1);
    expect(days[0].spikeCount).toEqual(flat(0));
  });
});

describe('the share of the days’ consumption that the spikes hold', () => {
  const points = withSpikes(base(), SPIKES);
  const reading = readingOf(points);

  /** From the raw readings: the CU-seconds of the spikes of the days, over the CU-seconds of all their readings. */
  const independentShare = (days: number[]) => {
    const picked = points.filter((p) => days.includes(dayOf(p)));
    const spikeCu = picked.filter(isSpike).reduce((sum, p) => sum + cuSeconds(p), 0);
    const allCu = picked.reduce((sum, p) => sum + cuSeconds(p), 0);
    return { share: Math.round((spikeCu / allCu) * 1000) / 10, count: picked.filter(isSpike).length };
  };

  it('is the one an independent calculation from the raw readings gives, for the working days', () => {
    const expected = independentShare(WORKING);
    const report = loadProfile(reading, DEFAULT_DAY_CHOICE).spikes!;
    expect(report.count).toBe(expected.count);
    expect(report.count).toBe(4);
    expect(report.sharePct).toBe(expected.share);
  });

  it('is the one for every day, which counts the spike of the weekend too', () => {
    const expected = independentShare([...Array(14).keys()]);
    const report = loadProfile(reading, everyDay()).spikes!;
    expect(report.count).toBe(5);
    expect(report.sharePct).toBe(expected.share);
  });

  it('is the one of the day picked, when one day is picked', () => {
    const one: DayChoice = { mode: 'one', average: 'working', one: '2026-01-13' };
    const expected = independentShare([8]);
    const report = loadProfile(reading, one).spikes!;
    expect(report.count).toBe(2);
    expect(report.sharePct).toBe(expected.share);
  });

  it('is 0 for days without a spike, and says there are none', () => {
    const report = loadProfile(reading, { mode: 'one', average: 'working', one: '2026-01-07' }).spikes!;
    expect(report).toMatchObject({ count: 0, sharePct: 0, material: false, addedPct: 0 });
  });

  it('is over the whole reading, partial days included, when no days are picked', () => {
    const expected = independentShare([...Array(14).keys()]);
    const report = readingSpikes(reading)!;
    expect(report.count).toBe(5);
    expect(report.sharePct).toBe(expected.share);
    expect(report.mode).toBe('left-out');
  });

  it('does not move when the baseline that keeps the spikes is chosen: it is the share of the same days', () => {
    expect(loadProfile(reading, kept()).spikes!.sharePct).toBe(loadProfile(reading, DEFAULT_DAY_CHOICE).spikes!.sharePct);
  });
});

describe('what is material', () => {
  it('is a share at which the baseline holds 4 in 5 of what the capacity consumed: 25% less, the swing the planner applies to the existing load', () => {
    expect(MATERIAL_SPIKE_SHARE_PCT).toBe(20);
    expect(SENSITIVITY_SWING).toBe(0.25);
    expect(1 / (1 - MATERIAL_SPIKE_SHARE_PCT / 100) - 1).toBeCloseTo(SENSITIVITY_SWING, 12);
  });

  /** A flat 15% day on an F4 holds 51,840 CU-seconds; a spike of a quarter of that is a fifth of the day's consumption. */
  const shareFor = (spikeCuSeconds: number) => {
    const pct = (spikeCuSeconds / F4) * 100;
    const points = withSpikes(syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: flat(15), skuCuSeconds: F4 }), [spikeAt(1, 12, 0, pct), spikeAt(2, 12, 0, pct), spikeAt(3, 12, 0, pct)]);
    return loadProfile(readingOf(points), { mode: 'average', average: ['2026-01-06', '2026-01-07', '2026-01-08'], one: null }).spikes!;
  };

  it('is not reached just under it, and is reached just over it', () => {
    const under = shareFor(12_900);
    expect(under.sharePct).toBe(19.9);
    expect(under.material).toBe(false);
    const over = shareFor(13_000);
    expect(over.sharePct).toBe(20.1);
    expect(over.material).toBe(true);
  });

  it('is judged on the share as it is stored and shown, to a tenth of a point: a share that reads 20.0% is never below 20%', () => {
    // 12,907 CU-seconds are 19.94% of the days' consumption (shown 19.9%), and 12,923 are 19.96% (shown 20.0%).
    const below = shareFor(12_907);
    expect(below.sharePct).toBe(19.9);
    expect(below.material).toBe(false);
    const reads20 = shareFor(12_923);
    expect(reads20.sharePct).toBe(20);
    expect(reads20.material).toBe(true);
  });

  it('has one rounding only, so what is shown, what is stored and what is judged cannot disagree: 19.9476% is 19.9%, not 19.95% and so 20.0%', () => {
    // 12,913 CU-seconds are 19.9476% of the days' consumption: rounded to a hundredth first, it would be shown as 20.0%.
    const band = shareFor(12_913);
    expect(band.sharePct).toBe(19.9);
    expect(formatPct(band.sharePct, 1)).toBe('19.9%');
    expect(band.material).toBe(false);
    for (const spikeCuSeconds of [12_900, 12_907, 12_913, 12_916, 12_923, 13_000]) {
      const report = shareFor(spikeCuSeconds);
      expect(report.sharePct).toBe(Number(report.sharePct.toFixed(1)));
      expect(report.material).toBe(Number(formatPct(report.sharePct, 1).replace('%', '')) >= MATERIAL_SPIKE_SHARE_PCT);
    }
  });

  it('is reached by all, and not by none', () => {
    expect(shareFor(1).material).toBe(false);
    expect(shareFor(500_000).material).toBe(true);
    expect(shareFor(500_000).sharePct).toBeGreaterThan(90);
  });
});

describe('the baseline that keeps the consumption of the spikes', () => {
  const points = withSpikes(base(), SPIKES);
  const reading = readingOf(points);
  const left = loadProfile(reading, DEFAULT_DAY_CHOICE);
  const keptProfile = loadProfile(reading, kept());

  /** Independent: what each hour of each working day averages over the readings it has, and what each day's spikes add per hour of it. */
  const model = () => {
    const perDay = WORKING.map((day) => {
      const own = points.filter((p) => dayOf(p) === day);
      const added = own.filter(isSpike).reduce((sum, p) => sum + cuSeconds(p), 0) / (CUS * 86_400) * 100;
      const hours = Array.from({ length: 24 }, (_, hour) => {
        const inHour = own.filter((p) => Math.floor((p.t - START - day * DAY) / HOUR) === hour && !isSpike(p));
        return inHour.length === 0 ? null : (inHour.reduce((sum, p) => sum + p.backgroundPct + p.interactivePct, 0) / inHour.length);
      });
      return { added, hours };
    });
    return perDay;
  };

  it('does not change the baseline that leaves them out, and says which of the two it is', () => {
    expect(left.spikes!.mode).toBe('left-out');
    expect(left.avg).toEqual(loadProfile(reading, { ...DEFAULT_DAY_CHOICE, spikes: 'left-out' }).avg);
    expect(left.p95).toEqual(loadProfile(reading, { ...DEFAULT_DAY_CHOICE, spikes: 'left-out' }).p95);
    expect(keptProfile.spikes!.mode).toBe('kept');
  });

  it('adds to each hour the consumption of the spikes of each day, spread evenly over its 24 hours: the average of the independent calculation', () => {
    const perDay = model();
    for (let hour = 0; hour < 24; hour += 1) {
      const expected = mean(perDay.map((d) => (d.hours[hour] ?? 0) + d.added));
      expect(keptProfile.avg[hour]).toBeCloseTo(expected, 1);
    }
  });

  it('takes the busy day of the days with the spikes in them, not of the average of the spikes: the P95 of the independent calculation', () => {
    const perDay = model();
    for (let hour = 0; hour < 24; hour += 1) {
      const expected = p95(perDay.map((d) => (d.hours[hour] ?? 0) + d.added));
      expect(keptProfile.p95[hour]).toBeCloseTo(expected, 1);
      // Every working day has the same ramp, so the busy day is the ramp plus the busy day of the spikes: more than their average.
      expect(keptProfile.p95[hour] - left.p95[hour]).toBeCloseTo(p95(perDay.map((d) => d.added)), 1);
    }
    expect(p95(perDay.map((d) => d.added))).toBeGreaterThan(mean(perDay.map((d) => d.added)) * 3);
  });

  it('reports how much they add to every hour, on average over the days: what the baseline that keeps them adds, and what the other would', () => {
    const perDay = model();
    expect(keptProfile.spikes!.addedPct).toBeCloseTo(mean(perDay.map((d) => d.added)), 1);
    expect(left.spikes!.addedPct).toBe(keptProfile.spikes!.addedPct);
    expect(mean(keptProfile.avg) - mean(left.avg)).toBeCloseTo(left.spikes!.addedPct, 1);
  });

  it('keeps the consumption of the days it is made from: the hours add up to the days’ consumption in CU-seconds', () => {
    // On a capacity that ran every hour, the average of the 24 hourly averages is the average utilization of a day.
    const perDay = model();
    const readings = mean(perDay.map((d) => mean(d.hours.map((h) => h ?? 0))));
    expect(mean(keptProfile.avg)).toBeCloseTo(readings + mean(perDay.map((d) => d.added)), 1);
  });

  it('is the share it states: the spikes’ part of what the baseline holds equals the share of the days’ consumption', () => {
    const report = keptProfile.spikes!;
    const hourly = mean(keptProfile.avg);
    expect((report.addedPct / hourly) * 100).toBeCloseTo(report.sharePct, 0);
  });

  it('makes the added consumption background use, because smoothing spreads it over 24 hours', () => {
    const before = left.backgroundSharePct!;
    const after = keptProfile.backgroundSharePct!;
    expect(after).toHaveLength(24);
    for (let hour = 0; hour < 24; hour += 1) expect(after[hour]).toBeGreaterThan(before[hour]);
    const perDay = model();
    // The fixture is 60% background: with the spikes counted as all background, the share of an hour rises to (0.6 x load + added) / (load + added).
    const load = mean(perDay.map((d) => d.hours[10]!));
    const added = mean(perDay.map((d) => d.added));
    expect(after[10]).toBeCloseTo(((0.6 * load + added) / (load + added)) * 100, 0);
  });

  it('adds the spikes of the one day picked to each of its hours, as it was', () => {
    const one: DayChoice = { mode: 'one', average: 'working', one: '2026-01-13' };
    const plain = loadProfile(reading, one);
    const withSpikesKept = loadProfile(reading, kept(one));
    const added = points.filter((p) => dayOf(p) === 8 && isSpike(p)).reduce((sum, p) => sum + cuSeconds(p), 0) / (CUS * 86_400) * 100;
    for (let hour = 0; hour < 24; hour += 1) expect(withSpikesKept.avg[hour]).toBeCloseTo(plain.avg[hour] + added, 1);
    expect(withSpikesKept.p95).toEqual(withSpikesKept.avg);
  });

  it('adds nothing for days without spikes', () => {
    const quiet: DayChoice = { mode: 'one', average: 'working', one: '2026-01-07' };
    expect(loadProfile(reading, kept(quiet)).avg).toEqual(loadProfile(reading, quiet).avg);
  });

  it('gives the hours the capacity did not run the spread alone, so the baseline keeps the whole consumption', () => {
    // Paused from 02:00 to 07:00 every day: those hours wrote no readings.
    const paused = withSpikes(base(), SPIKES).filter((p) => {
      const hour = Math.floor((p.t - START) / HOUR) % 24;
      return hour < 2 || hour >= 7;
    });
    const withPause = readingOf(paused);
    const plain = loadProfile(withPause, DEFAULT_DAY_CHOICE);
    const keptPause = loadProfile(withPause, kept());
    expect(plain.avg.slice(2, 7)).toEqual(flat(0).slice(2, 7));
    const added = WORKING.map((day) => (paused.filter((p) => dayOf(p) === day && isSpike(p)).reduce((sum, p) => sum + cuSeconds(p), 0) / (CUS * 86_400)) * 100);
    for (let hour = 2; hour < 7; hour += 1) {
      expect(keptPause.avg[hour]).toBeCloseTo(mean(added), 1);
      expect(keptPause.p95[hour]).toBeCloseTo(p95(added), 1);
    }
    // The hours it ran keep their own load as well.
    expect(keptPause.avg[10]).toBeGreaterThan(plain.avg[10]);
    expect(keptPause.backgroundSharePct![3]).toBe(100);
  });

  it('is the same baseline for the same readings: nothing in it depends on time or on chance', () => {
    expect(loadProfile(readingOf(withSpikes(base(), SPIKES)), kept())).toEqual(keptProfile);
  });

  it('has nothing to keep when the reading holds no spike, so the two baselines are one', () => {
    const calm = readingOf(base());
    expect(loadProfile(calm, kept()).avg).toEqual(loadProfile(calm, DEFAULT_DAY_CHOICE).avg);
    expect(loadProfile(calm, kept()).p95).toEqual(loadProfile(calm, DEFAULT_DAY_CHOICE).p95);
  });
});

describe('the baseline that keeps the consumption, when the days did not run the same hours', () => {
  /** Thursday 8 Jan was paused all day but for the reading after the resume (a big spike), and Tuesday 6 Jan from 02:00 to 07:00. */
  const PAUSED_SPIKES = [spikeAt(1, 23, 30, 8_000), spikeAt(3, 12, 0, 30_000), spikeAt(8, 6, 30, 15_000), spikeAt(5, 14, 0, 3_000), spikeAt(8, 22, 0, 700)];
  const hourOf = (point: Timepoint) => Math.floor((point.t - START - dayOf(point) * DAY) / HOUR);
  const written = (point: Timepoint) => (dayOf(point) === 3 ? isSpike(point) : dayOf(point) === 1 ? hourOf(point) < 2 || hourOf(point) >= 7 : true);
  const points = withSpikes(base(), PAUSED_SPIKES).filter(written);
  const reading = readingOf(points);
  const left = loadProfile(reading, DEFAULT_DAY_CHOICE);
  const keptProfile = loadProfile(reading, kept());

  /** Independent, from the raw readings: the readings of an hour of a day, whether it ran (at least half of its readings), its load while it ran, and what the day's spikes add per hour. */
  const inHour = (day: number, hour: number) => points.filter((p) => dayOf(p) === day && hourOf(p) === hour && !isSpike(p));
  const ran = (day: number, hour: number) => inHour(day, hour).length >= 60;
  const load = (day: number, hour: number) => mean(inHour(day, hour).map((p) => p.backgroundPct + p.interactivePct));
  const spread = (day: number) => (points.filter((p) => dayOf(p) === day && isSpike(p)).reduce((sum, p) => sum + cuSeconds(p), 0) / (CUS * 86_400)) * 100;
  /** What each working day holds at an hour: its own load where it ran, the typical load of the days that ran where it did not, and its spread. */
  const valuesAt = (hour: number) => {
    const ranOn = WORKING.filter((day) => ran(day, hour));
    const typical = ranOn.length > 0 ? mean(ranOn.map((day) => load(day, hour))) : 0;
    return WORKING.map((day) => (ran(day, hour) ? load(day, hour) : typical) + spread(day));
  };

  it('leaves the baseline that leaves them out as it was: the average of the days that ran each hour', () => {
    for (let hour = 0; hour < 24; hour += 1) {
      expect(left.avg[hour]).toBeCloseTo(mean(WORKING.filter((day) => ran(day, hour)).map((day) => load(day, hour))), 1);
    }
    expect(left.pausedHours).toBe(24 + 5);
  });

  it('gives every day its own spread, whether it ran the hour or not: the average and the busy day of the independent calculation', () => {
    for (let hour = 0; hour < 24; hour += 1) {
      expect(keptProfile.avg[hour]).toBeCloseTo(mean(valuesAt(hour)), 1);
      expect(keptProfile.p95[hour]).toBeCloseTo(p95(valuesAt(hour)), 1);
    }
  });

  it('adds what it says it adds, and keeps all of the days’ spikes: the mean of their spreads over all the days picked, not only the days that ran', () => {
    const everyDay = mean(WORKING.map(spread));
    const ranDaysOnly = mean(WORKING.filter((day) => day !== 3).map(spread));
    expect(everyDay - ranDaysOnly).toBeGreaterThan(0.5);
    expect(keptProfile.spikes!.addedPct).toBeCloseTo(everyDay, 1);
    expect(mean(keptProfile.avg) - mean(left.avg)).toBeCloseTo(everyDay, 1);
  });

  it('counts the spike of the day that did not run at all', () => {
    expect(spread(3)).toBeGreaterThan(0);
    expect(keptProfile.spikes!.count).toBe(left.spikes!.count);
    expect(left.spikes!.count).toBe(WORKING.reduce((sum, day) => sum + points.filter((p) => dayOf(p) === day && isSpike(p)).length, 0));
  });
});

describe('a reading whose spikes are most of its consumption', () => {
  /** A capacity paused every night: each day's background work is settled in one reading, 40,000% of a timepoint, and the day's own readings are light. */
  const reading = () =>
    readingOf(
      withSpikes(
        syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: flat(8), skuCuSeconds: F4 }),
        Array.from({ length: 14 }, (_, day) => spikeAt(day, 23, 30, 40_000))
      )
    );

  it('holds most of the consumption in the spikes, which the baseline that leaves them out does not hold', () => {
    const report = loadProfile(reading(), DEFAULT_DAY_CHOICE).spikes!;
    // A day: 0.08 x 120 x 2,879 = 27,638 CU-seconds in readings, and 400 x 120 = 48,000 in its spike: 63.5%.
    expect(report.sharePct).toBeCloseTo(63.5, 0);
    expect(report.material).toBe(true);
    const left = loadProfile(reading(), DEFAULT_DAY_CHOICE);
    const keptOne = loadProfile(reading(), kept());
    // The baseline that keeps it is about 2.7 times the one that leaves it out: the load it stands for was that much.
    expect(mean(keptOne.avg) / mean(left.avg)).toBeGreaterThan(2.5);
    expect(mean(keptOne.avg)).toBeCloseTo(mean(left.avg) + report.addedPct, 1);
  });
});
