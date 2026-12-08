import { describe, expect, it } from 'vitest';

import type { CapacityBaseline } from '@/lib/advisor/contracts';
import { getSku } from '@/lib/planner/constants';

import { aggregateBaseline, windowAt } from './aggregate';
import { DEFAULT_DAY_CHOICE, calendarOf, chosenDates, dateLabel, describeDates, loadProfile, missingDates, readDays } from './days';
import { syntheticTimepoints } from './fixtures/synthetic';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A Monday. */
const START = Date.UTC(2026, 0, 5, 0, 0, 0);

const ramp = Array.from({ length: 24 }, (_, hour) => 10 + hour);

/** Fourteen days from a Monday: the weekdays carry the ramp, Saturday and Sunday a quarter of it. */
function quietWeekends(): CapacityBaseline {
  const now = new Date(START + 14 * DAY + 30 * 60_000);
  return aggregateBaseline({
    timepoints: syntheticTimepoints({
      startMs: START,
      days: 14,
      utcOffsetHours: 0,
      hourlyPct: ramp,
      skuCuSeconds: 120,
      dayFactor: (day) => (day % 7 >= 5 ? 0.25 : 1),
    }),
    window: windowAt(now.getTime(), 14, 0),
    source: 'fuam',
    capacityId: 'cap-1',
    capacityName: 'Capacity One',
    sku: getSku('F4'),
    now,
    newestMs: START + 14 * DAY - 30_000,
  });
}

/** The same load on the clock of the reading, for a reading that starts at any hour: `startMs` is where its first hour begins. */
function onTheClock(startMs: number, offsetHours = 0): CapacityBaseline {
  const values = Array.from({ length: 14 * 24 }, (_, index) => {
    const local = new Date(startMs + (offsetHours + index) * HOUR);
    const quiet = local.getUTCDay() === 0 || local.getUTCDay() === 6;
    return (quiet ? 0.25 : 1) * (10 + local.getUTCHours());
  });
  return { ...quietWeekends(), utcOffsetHours: offsetHours, hourlyCells: { startMs, values } };
}

/** A reading made in the evening: its first and its last day are partial. Thirteen whole days, Tue 6 Jan to Sun 18 Jan. */
const evening = () => onTheClock(START + 18 * HOUR);

describe('the days of a reading', () => {
  it('are the dates of the admin’s clock, and the first and last of them are partial when the reading was made in the evening', () => {
    const days = readDays(evening());
    expect(days).toHaveLength(15);
    expect(days[0]).toMatchObject({ date: '2026-01-05', weekday: 1, whole: false, fromHour: 18, toHour: 24 });
    expect(days[14]).toMatchObject({ date: '2026-01-19', weekday: 1, whole: false, fromHour: 0, toHour: 18 });
    expect(days.filter((day) => day.whole)).toHaveLength(13);
    // A working day runs the ramp, so it peaks at 33 at 23:00; a Saturday is a quarter of it.
    expect(days[1]).toMatchObject({ date: '2026-01-06', weekday: 2, whole: true, peakPct: 33, peakHour: 23, avgPct: 21.5 });
    expect(days[5]).toMatchObject({ date: '2026-01-10', weekday: 6, peakPct: 8.25 });
  });

  it('follow the clock of the admin, not UTC', () => {
    // Local time is UTC+2, so Monday 00:00 there is Sunday 22:00 UTC.
    const days = readDays(onTheClock(START - 2 * HOUR, 2));
    expect(days).toHaveLength(14);
    expect(days.every((day) => day.whole)).toBe(true);
    expect(days[0]).toMatchObject({ date: '2026-01-05', weekday: 1 });
  });

  it('are none when the reading came without its hours', () => {
    expect(readDays({ ...quietWeekends(), hourlyCells: undefined })).toEqual([]);
  });
});

describe('the dates a choice comes to', () => {
  const days = readDays(evening());
  const dates = (choice: Parameters<typeof chosenDates>[1]) => chosenDates(days, choice);
  const workingDays = ['2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09', '2026-01-12', '2026-01-13', '2026-01-14', '2026-01-15', '2026-01-16'];

  it('start from the working days, and leave the partial days out of every rule', () => {
    expect(dates(DEFAULT_DAY_CHOICE)).toEqual(workingDays);
    expect(dates({ ...DEFAULT_DAY_CHOICE, average: 'weekend' })).toEqual(['2026-01-10', '2026-01-11', '2026-01-17', '2026-01-18']);
    expect(dates({ ...DEFAULT_DAY_CHOICE, average: 'every' })).toHaveLength(13);
  });

  it('are the busiest day, the latest when several tie, or the day picked', () => {
    // Every working day peaks at 33: the latest of them is the busiest.
    expect(dates({ mode: 'one', average: 'working', one: null })).toEqual(['2026-01-16']);
    expect(dates({ mode: 'one', average: 'working', one: '2026-01-10' })).toEqual(['2026-01-10']);
  });

  it('keep the days picked that the reading holds, and fall back when it holds none of them', () => {
    expect(dates({ mode: 'average', average: ['2026-01-07', '2026-01-10', '2025-12-01'], one: null })).toEqual(['2026-01-07', '2026-01-10']);
    expect(dates({ mode: 'average', average: ['2025-12-01'], one: null })).toEqual(workingDays);
    expect(dates({ mode: 'one', average: 'working', one: '2025-12-01' })).toEqual(['2026-01-16']);
    // The partial first day cannot be chosen.
    expect(dates({ mode: 'one', average: 'working', one: '2026-01-05' })).toEqual(['2026-01-16']);
  });

  it('are none when no day of the reading is whole', () => {
    const short = readDays({ ...quietWeekends(), hourlyCells: { startMs: START + 6 * HOUR, values: Array<number>(20).fill(5) } });
    expect(chosenDates(short, DEFAULT_DAY_CHOICE)).toEqual([]);
  });

  it('name the days picked that the reading no longer holds, so the days used instead can be told', () => {
    expect(missingDates(days, { mode: 'average', average: ['2026-01-07', '2025-12-01'], one: null })).toEqual(['2025-12-01']);
    expect(missingDates(days, { mode: 'one', average: 'working', one: '2026-01-05' })).toEqual(['2026-01-05']);
    expect(missingDates(days, { mode: 'one', average: 'working', one: null })).toEqual([]);
    expect(missingDates(days, DEFAULT_DAY_CHOICE)).toEqual([]);
    expect(loadProfile(evening(), { mode: 'one', average: 'working', one: '2025-12-01' })).toMatchObject({ dates: ['2026-01-16'], missing: ['2025-12-01'] });
  });
});

describe('loadProfile', () => {
  it('works the average and the busy day of each hour out from the days chosen: the quiet weekend leaves the working days untouched', () => {
    const profile = loadProfile(quietWeekends(), DEFAULT_DAY_CHOICE);
    expect(profile.avg).toEqual(ramp);
    expect(profile.p95).toEqual(ramp);
    expect(profile).toMatchObject({ days: 10, selectable: true, label: '10 working days (Mon 5 Jan to Fri 16 Jan)' });
  });

  it('gives the weekend its own load, with the days behind each hour', () => {
    const quarter = ramp.map((value) => value / 4);
    const weekend = loadProfile(quietWeekends(), { ...DEFAULT_DAY_CHOICE, average: 'weekend' });
    expect(weekend).toMatchObject({ avg: quarter, p95: quarter, days: 4, label: '4 weekend days (Sat 10 Jan to Sun 18 Jan)' });
  });

  it('takes one day exactly as it was, with no busy day above it', () => {
    const day = loadProfile(quietWeekends(), { mode: 'one', average: 'working', one: '2026-01-10' });
    expect(day.avg).toEqual(ramp.map((value) => value / 4));
    expect(day.p95).toEqual(day.avg);
    expect(day).toMatchObject({ days: 1, dates: ['2026-01-10'], label: 'Sat 10 Jan', selectable: true });
  });

  it('lifts the busy day above the average when the days differ', () => {
    const base = quietWeekends();
    const cells = base.hourlyCells as NonNullable<CapacityBaseline['hourlyCells']>;
    // Wednesday 7 Jan is twice as busy as the other working days.
    const values = cells.values.map((value, index) => (Math.floor(index / 24) === 2 ? value * 2 : value));
    const profile = loadProfile({ ...base, hourlyCells: { ...cells, values } }, DEFAULT_DAY_CHOICE);
    // Nine days at 10 and one at 20 at midnight: the mean is 11, and 1 day in 20 is 15.5.
    expect(profile.avg[0]).toBeCloseTo(11, 5);
    expect(profile.p95[0]).toBeCloseTo(15.5, 5);
  });

  it('is the 24 values the reading came with when it has no hours, or no whole day, to choose from', () => {
    const bare: CapacityBaseline = { ...quietWeekends(), hourlyCells: undefined };
    expect(loadProfile(bare, DEFAULT_DAY_CHOICE)).toEqual({
      avg: bare.hourlyAvgPct,
      p95: bare.hourlyP95Pct,
      backgroundSharePct: null,
      dates: [],
      days: 0,
      label: '',
      missing: [],
      selectable: false,
      pausedHours: 0,
      hoursOfDays: 0,
      spikes: null,
    });
    const short: CapacityBaseline = { ...quietWeekends(), hourlyCells: { startMs: START + 6 * HOUR, values: Array<number>(20).fill(20) } };
    expect(loadProfile(short, DEFAULT_DAY_CHOICE)).toMatchObject({ avg: short.hourlyAvgPct, days: 0, selectable: false });
  });

  describe('with a paused capacity', () => {
    /** Wed 7 Jan was paused at 10:00 (no readings), and Thu 8 Jan ran only the second half of 11:00 (half the readings, so half the value). */
    function withPauses() {
      const base = quietWeekends();
      const cells = base.hourlyCells as NonNullable<CapacityBaseline['hourlyCells']>;
      const values = [...cells.values];
      const background = [...(cells.background ?? [])];
      const coverage = [...(cells.coverage ?? [])];
      const wed10 = 2 * 24 + 10;
      const thu11 = 3 * 24 + 11;
      values[wed10] = 0;
      background[wed10] = 0;
      coverage[wed10] = 0;
      values[thu11] /= 2;
      background[thu11] /= 2;
      coverage[thu11] = 0.5;
      return { ...base, hourlyCells: { ...cells, values, background, coverage } };
    }

    it('leaves the paused hour out of the average and the busy day, and takes the hour it ran in part by the load while it ran', () => {
      const profile = loadProfile(withPauses(), DEFAULT_DAY_CHOICE);
      // Counting the paused hour as zero would give 18 at 10:00 and 20.5 at 11:00.
      expect(profile.avg[10]).toBe(20);
      expect(profile.p95[10]).toBe(20);
      expect(profile.avg[11]).toBe(21);
      expect(profile).toMatchObject({ days: 10, pausedHours: 1, hoursOfDays: 240 });
    });

    it('shows one day exactly as it was, paused hour and all', () => {
      const day = loadProfile(withPauses(), { mode: 'one', average: 'working', one: '2026-01-07' });
      expect(day.avg[10]).toBe(0);
      expect(day).toMatchObject({ days: 1, pausedHours: 0 });
    });

    it('gives the background share of each hour from the hours that ran, and the share of the reading as a whole for an hour with no load', () => {
      const profile = loadProfile(withPauses(), DEFAULT_DAY_CHOICE);
      expect(profile.backgroundSharePct).toEqual(Array<number>(24).fill(60));
      // A reading that does not say which part is background gives no share.
      const bare = withPauses();
      const cells = bare.hourlyCells as NonNullable<CapacityBaseline['hourlyCells']>;
      expect(loadProfile({ ...bare, hourlyCells: { startMs: cells.startMs, values: cells.values } }, DEFAULT_DAY_CHOICE).backgroundSharePct).toBeNull();
    });

    it('lists the paused hours of a day as not seen, and every hour as seen for a reading that says nothing about them', () => {
      const days = readDays(withPauses());
      expect(days[2].seen[10]).toBe(false);
      expect(days[3].seen[11]).toBe(true);
      expect(days[3].running[11]).toBe(days[3].hours[11] * 2);
      const cells = withPauses().hourlyCells as NonNullable<CapacityBaseline['hourlyCells']>;
      const plain = readDays({ ...withPauses(), hourlyCells: { startMs: cells.startMs, values: cells.values } });
      expect(plain[2].seen.every(Boolean)).toBe(true);
      expect(plain[2].running).toEqual(plain[2].hours);
    });
  });
});

describe('naming days', () => {
  const days = readDays(evening());

  it('writes a date the way a person would', () => {
    expect(dateLabel('2026-01-08')).toBe('Thu 8 Jan');
    expect(dateLabel('2026-11-15')).toBe('Sun 15 Nov');
  });

  it('names one to three days by their dates, and more by what they are', () => {
    expect(describeDates(['2026-01-08'], days)).toBe('Thu 8 Jan');
    expect(describeDates(['2026-01-10', '2026-01-11', '2026-01-17'], days)).toBe('Sat 10 Jan, Sun 11 Jan and Sat 17 Jan');
    expect(describeDates(chosenDates(days, DEFAULT_DAY_CHOICE), days)).toBe('9 working days (Tue 6 Jan to Fri 16 Jan)');
    expect(describeDates(chosenDates(days, { ...DEFAULT_DAY_CHOICE, average: 'weekend' }), days)).toBe('4 weekend days (Sat 10 Jan to Sun 18 Jan)');
    expect(describeDates(chosenDates(days, { ...DEFAULT_DAY_CHOICE, average: 'every' }), days)).toBe('13 days (Tue 6 Jan to Sun 18 Jan)');
    expect(describeDates(['2026-01-06', '2026-01-07', '2026-01-08', '2026-01-13'], days)).toBe('4 days picked (Tue 6 Jan to Tue 13 Jan)');
    expect(describeDates([], days)).toBe('no day');
  });
});

describe('the calendar', () => {
  it('lays the days out as weeks, Monday first, with a gap where the reading has no day', () => {
    const weeks = calendarOf(readDays(onTheClock(START + 2 * DAY)));
    // From Wednesday 7 Jan: nothing before it in its week.
    expect(weeks[0].slice(0, 3).map((day) => day?.date ?? null)).toEqual([null, null, '2026-01-07']);
    expect(weeks[0]).toHaveLength(7);
  });

  it('keeps a week with only a partial day, where the day that cannot be chosen is seen', () => {
    const weeks = calendarOf(readDays(evening()));
    // Mon 5 Jan (partial) to Sun 11 Jan, Mon 12 Jan to Sun 18 Jan, then Mon 19 Jan (partial) alone.
    expect(weeks).toHaveLength(3);
    expect(weeks[0][0]).toMatchObject({ date: '2026-01-05', whole: false });
    expect(weeks[1].every((day) => day?.whole === true)).toBe(true);
    expect(weeks[2].map((day) => day?.date ?? null)).toEqual(['2026-01-19', null, null, null, null, null, null]);
    expect(weeks[2][0]).toMatchObject({ whole: false });
  });
});
