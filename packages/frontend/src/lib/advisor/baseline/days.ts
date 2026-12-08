/**
 * Which days of the history the existing load is made from. A reading holds every hour of its last days, so the
 * admin can take one day as it was, or average several, with no new read. Dates are those of the admin's own
 * clock, the one the hours are on.
 */
import type { CapacityBaseline } from '@/lib/advisor/contracts';
import { DEFAULT_BACKGROUND_SHARE_PCT, MATERIAL_SPIKE_SHARE_PCT } from '@/lib/planner/constants';
import { quantileSorted } from '@/lib/planner/rng';
import type { SpikeMode, SpikeReport } from '@/lib/planner/types';

import { SEEN_HOUR_COVERAGE } from './aggregate';

export { MATERIAL_SPIKE_SHARE_PCT };
export type { SpikeMode, SpikeReport };

/** As `Date#getUTCDay` on the local time: 0 is Sunday. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const WEEKDAY_SHORT: Record<Weekday, string> = { 0: 'Sun', 1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat' };
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const HOURS_PER_DAY = 24;
/** Below this many days, the busy-day line is hardly more than the busiest day seen. */
export const THIN_DAYS = 5;

const round = (value: number, digits: number) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
const mean = (values: number[]) => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);

/** The weekday of a date written "2026-11-12". */
export function weekdayOf(date: string): Weekday {
  return new Date(`${date}T00:00:00Z`).getUTCDay() as Weekday;
}

/** The day of the month and the month of a date written "2026-11-12": 12 and "Nov". */
export function monthDay(date: string): { day: number; month: string } {
  const [, month, day] = date.split('-').map(Number);
  return { day, month: MONTH_SHORT[month - 1] };
}

/** A date as a person writes it: "Thu 12 Nov". */
export function dateLabel(date: string): string {
  const { day, month } = monthDay(date);
  return `${WEEKDAY_SHORT[weekdayOf(date)]} ${day} ${month}`;
}

/** One day of a reading, on the admin's clock. */
export interface ReadDay {
  /** "2026-11-12". */
  date: string;
  weekday: Weekday;
  /** All 24 hours of it are in the reading. Only a whole day can be chosen: the first and the last day of a reading rarely are. */
  whole: boolean;
  /** The first hour of the day in the reading, and the hour after its last: 0 and 24 for a whole day. */
  fromHour: number;
  toHour: number;
  /** The utilization of each hour of the day as a share of the current size, 0 for an hour the reading does not hold. */
  hours: number[];
  /** The background part of each hour, on the same scale. All zero when the reading does not say. */
  background: number[];
  /** Whether the capacity was running in each hour (it writes no readings while paused). All true when the reading does not say. */
  seen: boolean[];
  /** The load of each hour while the capacity ran: `hours` over the share of the hour that has readings. Equal to `hours` for a whole hour. */
  running: number[];
  /**
   * What the readings above 500% of the capacity that fell in each hour would add to the hour's average, on the same scale
   * as `hours` (which leaves them out), and how many there were. All zero when the reading does not say.
   */
  spikes: number[];
  spikeCount: number[];
  /** The average of the hours read, and the busiest of them with its hour. */
  avgPct: number;
  peakPct: number;
  peakHour: number;
}

/** The days a reading touches, oldest first. None when it came without its hours. */
export function readDays(baseline: CapacityBaseline): ReadDay[] {
  const cells = baseline.hourlyCells;
  if (!cells || cells.values.length === 0) return [];
  const offsetMs = Math.round(baseline.utcOffsetHours * 60) * 60_000;
  const found = new Map<string, { hours: number[]; background: number[]; seen: boolean[]; running: number[]; spikes: number[]; spikeCount: number[]; read: number[] }>();
  cells.values.forEach((value, index) => {
    const local = new Date(cells.startMs + offsetMs + index * HOUR_MS);
    const date = local.toISOString().slice(0, 10);
    let day = found.get(date);
    if (!day) {
      day = {
        hours: Array<number>(HOURS_PER_DAY).fill(0),
        background: Array<number>(HOURS_PER_DAY).fill(0),
        seen: Array<boolean>(HOURS_PER_DAY).fill(true),
        running: Array<number>(HOURS_PER_DAY).fill(0),
        spikes: Array<number>(HOURS_PER_DAY).fill(0),
        spikeCount: Array<number>(HOURS_PER_DAY).fill(0),
        read: [],
      };
      found.set(date, day);
    }
    const hour = local.getUTCHours();
    const coverage = cells.coverage?.[index];
    day.hours[hour] = value;
    day.background[hour] = cells.background?.[index] ?? 0;
    day.seen[hour] = coverage === undefined || coverage >= SEEN_HOUR_COVERAGE;
    day.running[hour] = coverage === undefined ? value : coverage > 0 ? value / coverage : 0;
    day.spikes[hour] = cells.spikes?.[index] ?? 0;
    day.spikeCount[hour] = cells.spikeCount?.[index] ?? 0;
    day.read.push(hour);
  });
  return [...found.entries()].map(([date, { hours, background, seen, running, spikes, spikeCount, read }]) => {
    const values = read.map((hour) => hours[hour]);
    const peak = Math.max(...values);
    return {
      date,
      weekday: weekdayOf(date),
      whole: read.length === HOURS_PER_DAY,
      fromHour: Math.min(...read),
      toHour: Math.max(...read) + 1,
      hours,
      background,
      seen,
      running,
      spikes,
      spikeCount,
      avgPct: round(mean(values), 2),
      peakPct: round(peak, 2),
      peakHour: read.find((hour) => hours[hour] === peak) ?? 0,
    };
  });
}

/** A set of days that follows the reading when it is read again: the days of a kind. */
export type DayRule = 'working' | 'weekend' | 'every';

export interface DayChoice {
  /** One day as it was, or the average of several. */
  mode: 'one' | 'average';
  /** The days averaged: a rule, which follows the reading, or the dates the admin picked. */
  average: DayRule | readonly string[];
  /** The day shown alone: a date the admin picked, or null for the busiest. */
  one: string | null;
  /** What to do with the consumption of the readings above 500%: left out when absent. An explicit choice, never made silently. */
  spikes?: SpikeMode;
}

/** The questions come on working days, so their average is where the plan starts. */
export const DEFAULT_DAY_CHOICE: DayChoice = { mode: 'average', average: 'working', one: null };

const isWorking = (day: Pick<ReadDay, 'weekday'>) => day.weekday >= 1 && day.weekday <= 5;

/** The whole days of a kind, oldest first. */
export function daysOfRule(days: readonly ReadDay[], rule: DayRule): ReadDay[] {
  const whole = days.filter((day) => day.whole);
  if (rule === 'every') return whole;
  return whole.filter((day) => isWorking(day) === (rule === 'working'));
}

/** The whole day with the highest peak hour; the latest when two tie. */
export function busiestDay(days: readonly ReadDay[]): ReadDay | null {
  return days.reduce<ReadDay | null>((best, day) => (day.whole && (best === null || day.peakPct >= best.peakPct) ? day : best), null);
}

/** The dates a choice comes to for a reading, oldest first. None when the reading holds no whole day. */
export function chosenDates(days: readonly ReadDay[], choice: DayChoice): string[] {
  const whole = days.filter((day) => day.whole);
  if (whole.length === 0) return [];
  if (choice.mode === 'one') {
    const picked = choice.one === null ? undefined : whole.find((day) => day.date === choice.one);
    return [(picked ?? busiestDay(days) ?? whole[0]).date];
  }
  const { average } = choice;
  const wanted = typeof average === 'string' ? daysOfRule(days, average) : whole.filter((day) => average.includes(day.date));
  if (wanted.length > 0) return wanted.map((day) => day.date);
  // What was asked for is not in this reading (it has moved on): the working days, or every day when there are none.
  const working = daysOfRule(days, 'working');
  return (working.length > 0 ? working : whole).map((day) => day.date);
}

export function sameDates(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((date) => b.includes(date));
}

/** The dates a choice names that the reading does not hold as a whole day: days that have moved out of it since they were picked. */
export function missingDates(days: readonly ReadDay[], choice: DayChoice): string[] {
  const whole = new Set(days.filter((day) => day.whole).map((day) => day.date));
  if (choice.mode === 'one') return choice.one !== null && !whole.has(choice.one) ? [choice.one] : [];
  return typeof choice.average === 'string' ? [] : choice.average.filter((date) => !whole.has(date));
}

const listed = (items: string[]) => (items.length === 1 ? items[0] : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/** “Thu 12 Nov”, “Sat 7 Nov, Sun 8 Nov and Sat 14 Nov”, “10 working days (Mon 2 Nov to Fri 13 Nov)”. */
export function describeDates(dates: readonly string[], days: readonly ReadDay[]): string {
  const picked = days.filter((day) => dates.includes(day.date));
  if (picked.length === 0) return 'no day';
  if (picked.length <= 3) return listed(picked.map((day) => dateLabel(day.date)));
  const isRule = (rule: DayRule) => sameDates(daysOfRule(days, rule).map((day) => day.date), picked.map((day) => day.date));
  const kind = isRule('working') ? 'working days' : isRule('weekend') ? 'weekend days' : isRule('every') ? 'days' : 'days picked';
  return `${picked.length} ${kind} (${dateLabel(picked[0].date)} to ${dateLabel(picked[picked.length - 1].date)})`;
}

/**
 * The days laid out as weeks, Monday first, the way a calendar shows them. A null is a day the reading does not
 * have. A week with only a partial day is kept: it is where the day that cannot be chosen, today for one, is seen.
 */
export function calendarOf(days: readonly ReadDay[]): (ReadDay | null)[][] {
  if (days.length === 0) return [];
  const byDate = new Map(days.map((day) => [day.date, day]));
  const first = Date.parse(`${days[0].date}T00:00:00Z`);
  const last = Date.parse(`${days[days.length - 1].date}T00:00:00Z`);
  const weeks: (ReadDay | null)[][] = [];
  for (let monday = first - ((days[0].weekday + 6) % 7) * DAY_MS; monday <= last; monday += 7 * DAY_MS) {
    weeks.push(Array.from({ length: 7 }, (_, offset) => byDate.get(new Date(monday + offset * DAY_MS).toISOString().slice(0, 10)) ?? null));
  }
  return weeks;
}

export interface LoadProfile {
  /** The 24 hourly averages and the 24 hourly busy-day (P95) values of the days chosen. One day gives its own 24 values twice. */
  avg: number[];
  p95: number[];
  /** The share of each hour that was background use, in percent (0 to 100): 24 values. Null when the reading cannot say. */
  backgroundSharePct: number[] | null;
  /** The dates they are made from, oldest first. */
  dates: string[];
  /** How many days stand behind each hour: 0 when the reading holds no whole day to choose. */
  days: number;
  /** The days in words, “Thu 12 Nov” or “10 working days (Mon 2 Nov to Fri 13 Nov)”. */
  label: string;
  /** Dates the choice names that this reading no longer holds, as after a new read: the load is made from the other days. */
  missing: string[];
  /** The reading holds the hours of whole days, so the days can be chosen. */
  selectable: boolean;
  /**
   * Hours of the chosen days in which the capacity was paused (it writes no readings): left out of the averages and of
   * the busy-day line, out of `hoursOfDays` in all. Zero for one day, which is shown as it was.
   */
  pausedHours: number;
  hoursOfDays: number;
  /**
   * The readings above 500% in the days chosen and the share of their consumption: the load is made as `spikes.mode` says.
   * Null when the reading does not record them.
   */
  spikes: SpikeReport | null;
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

function spikeReport(mode: SpikeMode, count: number, spiked: number, read: number, hours: number): SpikeReport {
  const total = spiked + read;
  // The share is kept to a tenth of a point, as it is shown everywhere, so that the figure on screen, the one stored and the one
  // that is judged material are the same: a share that reads 20.0% is never "below 20%".
  const sharePct = round(total > 0 ? (spiked / total) * 100 : 0, 1);
  return { mode, count, sharePct, material: count > 0 && sharePct >= MATERIAL_SPIKE_SHARE_PCT, addedPct: round(hours > 0 ? spiked / hours : 0, 2) };
}

/**
 * The readings above 500% of a whole reading, partial days included, as the baseline that leaves them out has them. Null
 * when the reading does not record them (it came from a source that gave only the 24 values, or before they were kept).
 */
export function readingSpikes(baseline: CapacityBaseline): SpikeReport | null {
  const cells = baseline.hourlyCells;
  if (!cells?.spikes) return null;
  const count = cells.spikeCount ? sum(cells.spikeCount) : baseline.quality.outliersExcluded;
  return spikeReport('left-out', count, sum(cells.spikes), sum(cells.values), cells.values.length);
}

/**
 * The load of the days a choice comes to. Without the hour-by-hour detail (a reading from a source that gave
 * only the 24 values), or with no whole day in it, it is the 24 values the reading came with.
 *
 * Several days are averaged over the hours the capacity ran: a paused hour is not an idle one, so counting it as zero
 * would make the load of the hours it did run look lighter than it was. One day is shown as it was.
 *
 * The readings above 500% are a paused capacity's settlement: consumption used earlier, booked at one timepoint. By
 * default they are left out of the hours, and their share of the days' consumption is reported. With
 * `choice.spikes` set to 'kept', the consumption of each day's readings is spread evenly over the 24 hours of that
 * day (Microsoft smooths background use over 24 hours, and does not say in which hour a paused capacity's consumption was
 * used, so an even spread is the assumption; the day it was read in is used so that every spike lands inside the days that
 * were read, whichever day the work behind it was done on) and added to every hour of that day. Where the capacity did
 * not run an hour of a day, that day has the typical load of the days that did, and its own spread; an hour it never ran
 * in any of the days gets the spread alone. So the baseline holds all of the days' consumption, and what it adds to an
 * average hour (`SpikeReport.addedPct`) is exactly the mean of the days' spreads. The busy day is then taken over the
 * days with their spikes in them.
 */
export function loadProfile(baseline: CapacityBaseline, choice: DayChoice): LoadProfile {
  const days = readDays(baseline);
  const dates = chosenDates(days, choice);
  if (dates.length === 0) {
    return { avg: baseline.hourlyAvgPct, p95: baseline.hourlyP95Pct, backgroundSharePct: null, dates: [], days: 0, label: '', missing: [], selectable: false, pausedHours: 0, hoursOfDays: 0, spikes: readingSpikes(baseline) };
  }

  const picked = days.filter((day) => dates.includes(day.date));
  const label = describeDates(dates, days);
  const missing = missingDates(days, choice);
  const hasBackground = baseline.hourlyCells?.background !== undefined;

  const recorded = baseline.hourlyCells?.spikes !== undefined;
  const mode: SpikeMode = choice.spikes === 'kept' ? 'kept' : 'left-out';
  const spiked = sum(picked.map((day) => sum(day.spikes)));
  const spikes = recorded ? spikeReport(mode, sum(picked.map((day) => sum(day.spikeCount))), spiked, sum(picked.map((day) => sum(day.hours))), picked.length * HOURS_PER_DAY) : null;
  /** The baseline that keeps the consumption of the spikes: chosen, and with some to keep. */
  const keeps = recorded && mode === 'kept' && spiked > 0;
  /** What a day's spikes add to each of its hours, in points: 0 unless the baseline keeps them. */
  const added = (day: ReadDay) => (keeps ? sum(day.spikes) / HOURS_PER_DAY : 0);
  /** What the spikes add to an hour of the average day: the mean over all the days picked, whether the capacity ran that hour on each of them or not. */
  const spread = mean(picked.map(added));

  const shareOf = (use: (day: ReadDay, hour: number) => boolean): number[] | null => {
    if (!hasBackground) return null;
    let totalBackground = 0;
    let total = 0;
    const perHour = Array.from({ length: HOURS_PER_DAY }, (_, hour) => {
      const used = picked.filter((day) => use(day, hour));
      const loadBackground = sum(used.map((day) => day.background[hour]));
      const load = sum(used.map((day) => day.hours[hour]));
      totalBackground += loadBackground;
      total += load;
      // The load of the days that ran the hour, and the spread of the spikes, which is all background use: an hour the
      // capacity never ran in these days holds the spread alone.
      const n = Math.max(used.length, 1);
      return { bg: loadBackground / n + spread, all: load / n + spread };
    });
    const overall = total > 0 ? totalBackground / total : DEFAULT_BACKGROUND_SHARE_PCT / 100;
    return perHour.map(({ bg, all }) => round(Math.min(Math.max(all > 0 ? bg / all : overall, 0), 1) * 100, 1));
  };

  if (picked.length === 1) {
    const extra = added(picked[0]);
    const hours = picked[0].hours.map((value) => round(value + extra, 2));
    return { avg: hours, p95: [...hours], backgroundSharePct: shareOf(() => true), dates, days: 1, label, missing, selectable: true, pausedHours: 0, hoursOfDays: HOURS_PER_DAY, spikes };
  }
  const ran = (hour: number) => picked.filter((day) => day.seen[hour]);
  const perHour = (hour: number) => {
    const running = ran(hour);
    if (!keeps) return running.map((day) => day.running[hour]);
    // Every day has its own spread. Where the capacity did not run an hour of a day, the day has the typical load of the days that did.
    const typical = running.length > 0 ? mean(running.map((day) => day.running[hour])) : 0;
    return picked.map((day) => (day.seen[hour] ? day.running[hour] : typical) + added(day));
  };
  const hoursOfDays = picked.length * HOURS_PER_DAY;
  const counted = sum(Array.from({ length: HOURS_PER_DAY }, (_, hour) => ran(hour).length));
  return {
    avg: Array.from({ length: HOURS_PER_DAY }, (_, hour) => round(mean(perHour(hour)), 2)),
    p95: Array.from({ length: HOURS_PER_DAY }, (_, hour) => {
      const values = perHour(hour);
      return values.length === 0 ? 0 : round(quantileSorted(values.sort((a, b) => a - b), 0.95), 2);
    }),
    backgroundSharePct: shareOf((day, hour) => day.seen[hour]),
    dates,
    days: picked.length,
    label,
    missing,
    selectable: true,
    pausedHours: hoursOfDays - counted,
    hoursOfDays,
    spikes,
  };
}
