/**
 * Step 2: what the capacity's own load figures say about themselves. Every claim here is checked against
 * `aggregateBaseline` (how the hourly values are made from the 30-second readings) and `capacityPatterns`.
 */
import { OUTLIER_PCT, SPARSE_BELOW_PCT, STALE_AFTER_HOURS } from '@/lib/advisor/baseline/aggregate';
import { THIN_DAYS } from '@/lib/advisor/baseline/days';
import { describeAge, type BaselineMode } from '@/lib/advisor/baseline/mapping';
import { DEFAULT_SOURCE, UNSUPPORTED_NOTICE } from '@/lib/advisor/baseline/sources';
import type { BaselineSourceId } from '@/lib/advisor/baseline/types';
import type { BaselineQuality } from '@/lib/advisor/contracts';
import { FUAM_PIPELINE, fuamRefreshLink, fuamState, type FuamState } from '@/lib/flow/fuam';
import { BUSY_SHARE, QUIET_SHARE } from '@/lib/flow/patterns';
import { formatLocalTime, formatOffset } from '@/lib/flow/time';
import { MATERIAL_SPIKE_SHARE_PCT, TIMEPOINT_SECONDS, TIMEPOINTS_PER_DAY, TIMEPOINTS_PER_HOUR, type Sku } from '@/lib/planner/constants';
import { formatInt, formatPct } from '@/lib/planner/format';
import type { SpikeReport } from '@/lib/planner/types';

import { momentText } from './text';
import type { Explanation } from './types';

const SECONDS_PER_DAY = 86_400;

const plural = (count: number, one: string, many: string) => `${formatInt(count)} ${count === 1 ? one : many}`;

/** The moment of a reading as a person writes it, or what was given when it does not parse. */
const readingAt = (utc: string) => (Number.isNaN(new Date(utc).getTime()) ? utc : momentText(utc));

/**
 * The reading the quality figures (coverage, spikes, minutes throttled) are counted over: all of it, on the
 * admin's clock, whatever days step 2 lets them pick within it.
 */
export interface ReadingScope {
  from: string;
  to: string;
  days: number;
  offsetHours: number;
  /** Step 2 lets the admin pick the days the chart is made from: these figures do not follow that pick. */
  picked: boolean;
}

/** "Counted over all 14 days read, from 3 Nov 2026, 17:00 to 17 Nov 2026, 17:00 (UTC+1), whichever days you pick below." */
function countedOver(scope: ReadingScope): string {
  const from = Date.parse(scope.from);
  const to = Date.parse(scope.to);
  const dates =
    Number.isNaN(from) || Number.isNaN(to) ? '' : `, from ${formatLocalTime(from, scope.offsetHours)} to ${formatLocalTime(to, scope.offsetHours)} (${formatOffset(scope.offsetHours)})`;
  return `Counted over all ${plural(scope.days, 'day', 'days')} read${dates}${scope.picked ? ', whichever days you pick below' : ''}.`;
}

/** Hours of the window that come after the newest reading: nothing was loaded for them yet, so they count as missing. */
function hoursAfterNewest(quality: BaselineQuality, scope: ReadingScope): number {
  if (quality.newestTimepoint === null) return 0;
  const hours = (Date.parse(scope.to) - Date.parse(quality.newestTimepoint)) / 3_600_000;
  return Number.isFinite(hours) ? Math.max(hours, 0) : 0;
}

export type SkuSource = 'fabric' | 'metrics' | 'picked' | 'plan';

/** A capacity size: how many CU it is, and what a CU gives. */
export function explainSku(sku: Sku, source: SkuSource): Explanation {
  const origin: Record<SkuSource, string> = {
    fabric: 'Fabric reports this size for the capacity.',
    metrics: '{Source} has this size on record. It can lag behind a resize.',
    picked: 'You chose it.',
    plan: 'The size the plan already uses. Change it if the capacity was resized.',
  };
  return {
    kind: source === 'picked' || source === 'plan' ? 'input' : 'measured',
    what: `Capacity size ${sku.name}`,
    source: origin[source],
    how: `${sku.name} has ${formatInt(sku.cus)} capacity units (CU). Each CU supplies 1 CU-second of compute every second: ${formatInt(sku.cus)} CU-s a second, ${formatInt(sku.cus * TIMEPOINT_SECONDS)} CU-s in a 30-second timepoint, ${formatInt(sku.cus * SECONDS_PER_DAY)} CU-s a day.`,
  };
}

/** Which days of the history a reading is made from, when the admin chose them: how they are called, and how many days the window holds. */
export interface DaySelection {
  label: string;
  windowDays: number;
}

/** The days a reading rests on: all of the last ones, or the chosen days among them. */
const readOver = (days: number, selection?: DaySelection) =>
  selection
    ? `over the last ${plural(selection.windowDays, 'day', 'days')}, on ${selection.label}`
    : `over the last ${plural(days, 'day', 'days')}`;

/** The spikes whose consumption the baseline keeps, when it does: only then do the hours hold more than the readings. */
const keptSpikes = (spikes?: SpikeReport | null) => (spikes?.mode === 'kept' && spikes.count > 0 ? spikes : undefined);

/** What keeping the consumption of the spikes puts in the hours, in words. */
const spreadOf = (kept: SpikeReport) =>
  `each spike’s CU-seconds are spread evenly over the 24 hours of the day it was read in and added to every hour of that day, about +${kept.addedPct.toFixed(1)} points on an average hour`;

/**
 * The bars of the hourly chart. With the baseline that keeps the consumption of the spikes (`spikes`) they hold the
 * readings and the spread of that consumption, which is an assumption: they are then calculated, not measured.
 */
export function explainHourlyAverage(days: number, sku: string, selection?: DaySelection, spikes?: SpikeReport | null): Explanation {
  const kept = keptSpikes(spikes);
  return {
    kind: kept ? 'calculated' : 'measured',
    what: days === 1 ? 'Utilization by hour' : 'Average utilization by hour',
    source: `{Source}: the capacity's utilization, read every 30 seconds ${readOver(days, selection)}.`,
    how: `For each hour of the day, the mean of its ${TIMEPOINTS_PER_HOUR} readings (background plus interactive use, as a share of ${sku})${
      days === 1
        ? ` on that day. Nothing is averaged across days. An hour with no readings shows ${kept ? 'the spread of the spikes alone' : 'as no use'}`
        : ', averaged over the days on which the capacity ran that hour. A paused capacity writes no readings, so an hour it did not run is left out of the average, not counted as no use; an hour that has at least half of its readings counts as run and is the mean of the readings it has, and one with fewer is left out as well'
    }.${
      kept
        ? ` You chose to keep the consumption of the spikes: ${spreadOf(kept)}. That spread is an assumption, not a reading (see Baseline for the spikes under the chart).${
            days === 1 ? '' : ' An hour the capacity did not run on a day takes the typical load of the days that ran it, and an hour it never ran in the days picked shows the spread alone.'
          }`
        : ` Readings above ${OUTLIER_PCT}% of the capacity (what a paused capacity is billed for the consumption it still held, booked at one timepoint) are left out of the hours, and counted: see the spikes under the chart.`
    }`,
    note: 'A reading taken on another size is converted to the current one.',
  };
}

/** The line of the hourly chart. */
export function explainHourlyBusyDay(days: number, sku: string, selection?: DaySelection, spikes?: SpikeReport | null): Explanation {
  const kept = keptSpikes(spikes);
  return {
    kind: kept ? 'calculated' : 'measured',
    what: 'Busy day (P95) by hour',
    source: `The same readings of {source} ${readOver(days, selection)}.`,
    how: `For each hour of the day, the 95th percentile, across the ${plural(days, 'day', 'days')}, of that hour's average utilization of ${sku}: the level that 1 day in 20 would exceed at that hour.${
      kept ? ' Each day’s value has that day’s own spread of the spikes in it (the baseline you chose keeps their consumption), so a day on which the capacity was paused weighs more in it.' : ''
    }`,
    note: days < 20 ? `With ${plural(days, 'day', 'days')} it sits close to the busiest day seen at that hour.` : undefined,
  };
}

/** The choice of the days of the history the existing load is made from. */
export function explainDays(input: { days: number; selection: DaySelection; sku: string; paused?: { hours: number; of: number } }): Explanation {
  const { days, selection, sku, paused } = input;
  const busiest = `The figure under each date is that day's busiest hour: the highest of its 24 hourly values, as a share of ${sku} (above 100% the day went over the size).`;
  const pausedHours =
    paused && paused.hours > 0
      ? ` The capacity did not run ${plural(paused.hours, 'hour', 'hours')} of the ${formatInt(paused.of)} these days hold (it was paused, so it wrote no readings, or fewer than half of them): each hour is averaged over the days it ran, and those hours are left out, not counted as no use.`
      : '';
  return {
    kind: 'input',
    what: 'Days of the history',
    source: `Your choice of which of the last ${plural(selection.windowDays, 'day', 'days')} the existing load is made from. The reading holds every hour of them, so a day can be taken as it was, or several averaged, with no new read. A capacity is rarely as busy on a weekend as on a working day, when most people will ask.`,
    how:
      days === 1
        ? `One day: its 24 hourly values are the load, as they were (${selection.label}). Nothing is averaged. ${busiest}`
        : `Several days: each hour is the average of that hour over the ${plural(days, 'day', 'days')} chosen (${selection.label}), and the busy-day line is its 95th percentile. ${busiest}${pausedHours}`,
    note: [
      'Only a day that the reading covers from its first hour to its last can be chosen: the first and the last day of a reading are usually partial, so they are greyed out. A day on which the capacity was paused can be chosen too; its hours that did not run are left out.',
      days > 1 && days < THIN_DAYS ? `With ${plural(days, 'day', 'days')} the busy-day line is hardly more than the busiest of them.` : null,
    ]
      .filter((sentence): sentence is string => sentence !== null)
      .join(' '),
  };
}

/** One hour of the chart, for a pointer resting on its column. */
export function explainHour(input: { hour: number; avgPct: number; busyPct: number | null; sku: string; days: number; selection?: DaySelection; spikes?: SpikeReport | null }): Explanation {
  const { hour, avgPct, busyPct, sku, days, selection } = input;
  const kept = keptSpikes(input.spikes);
  const at = `${String(hour).padStart(2, '0')}:00`;
  return {
    kind: kept ? 'calculated' : 'measured',
    what: `${at} to ${String((hour + 1) % 24).padStart(2, '0')}:00 on ${sku}`,
    source: selection
      ? `{Source}, on ${selection.label} (of the last ${plural(selection.windowDays, 'day', 'days')}).`
      : `{Source}, the last ${plural(days, 'day', 'days')}.`,
    how:
      busyPct === null
        ? `Utilization ${formatPct(avgPct, 1)}: the mean of the ${TIMEPOINTS_PER_HOUR} readings of this hour on that day${
            kept ? `, with the consumption of that day’s spikes spread evenly over its 24 hours (+${kept.addedPct.toFixed(1)} points in each)` : ''
          }.`
        : `Average ${formatPct(avgPct, 1)}: the mean of the ${TIMEPOINTS_PER_HOUR} readings of this hour, averaged over the days${
            kept ? `, with the consumption of the spikes spread evenly over the 24 hours of each day (about +${kept.addedPct.toFixed(1)} points on an average hour)` : ''
          }.\nBusy day ${formatPct(busyPct, 1)}: the 95th percentile of this hour across the days${kept ? ', each day with its own spread' : ''}.`,
  };
}

/** The one day of the history the existing load of every day of the month is. */
export function explainSingleDayLoad(input: { label: string; sku: string }): Explanation {
  return {
    kind: 'measured',
    what: `${input.label} as the existing load`,
    source: `{Source}: the capacity's utilization on ${input.label}, which you chose in step 2.`,
    how: `Its 24 hourly values (each the mean of its ${TIMEPOINTS_PER_HOUR} readings, as a share of ${input.sku}) are taken as the existing load of every day of the month: the forecast does not know weekdays.`,
  };
}

/** What a reading's age says about whether FUAM was refreshed. The newest reading is the one sign the app has of it, and a paused capacity has no new readings either. */
const FUAM_STATE_SENTENCE: Record<FuamState, string> = {
  fresh: 'The newest reading is recent, so FUAM looks refreshed.',
  recent: 'The newest reading is some hours old: FUAM was not refreshed since, or the capacity was quiet.',
  stale: 'The newest reading is old: FUAM has probably not been refreshed since, unless the capacity was paused.',
};

/** How old the newest reading is; with FUAM, also whether it looks refreshed and where to refresh it. */
export function explainAge(quality: BaselineQuality, source: BaselineSourceId = DEFAULT_SOURCE): Explanation {
  const age = quality.ageHours === null ? 'unknown' : describeAge(quality.ageHours);
  const how = `Now minus ${quality.newestTimepoint === null ? 'the newest reading' : `the newest reading (${readingAt(quality.newestTimepoint)})`}: ${age}.`;
  if (source !== 'fuam') {
    return {
      kind: 'measured',
      what: 'Age of the newest reading',
      source: '{Source}: the time of its newest 30-second reading of this capacity.',
      how,
      note: `A reading older than ${STALE_AFTER_HOURS} hours is called stale: the capacity was idle or the source stopped loading. The window then ends at the newest reading.`,
    };
  }
  return {
    kind: 'measured',
    what: 'Age of the newest reading',
    source: 'FUAM: the time of the newest 30-second reading of this capacity that it has loaded.',
    how,
    note: `FUAM holds only what its pipelines loaded on their last run, and this planner cannot start them. ${FUAM_STATE_SENTENCE[fuamState(quality)]} A reading older than ${STALE_AFTER_HOURS} hours is called stale: the window then ends at the newest reading. To bring FUAM up to date, run ${FUAM_PIPELINE}, then read again here.`,
    action: fuamRefreshLink() ?? undefined,
  };
}

/** How much of the window had readings. */
export function explainCoverage(quality: BaselineQuality, scope: ReadingScope): Explanation {
  const expected = scope.days * TIMEPOINTS_PER_DAY;
  const waiting = Math.floor(hoursAfterNewest(quality, scope));
  return {
    kind: 'measured',
    what: 'Coverage of the reading',
    source: `{Source}: the 30-second readings found for this capacity. ${countedOver(scope)}`,
    how: `Readings found ÷ readings a full window holds (${plural(scope.days, 'day', 'days')} × ${formatInt(TIMEPOINTS_PER_DAY)} = ${formatInt(expected)}) = ${formatPct(quality.coveragePct, 1)}.`,
    note: [
      `Below ${SPARSE_BELOW_PCT}% the curve rests on few readings. A paused capacity writes none: the hours it did not run are left out of the averages, not counted as no use.`,
      waiting >= 1
        ? `The last ${plural(waiting, 'hour', 'hours')} of the window come after the newest reading, so they count as missing too: this figure falls a little more with every hour {source} holds nothing newer.`
        : null,
      scope.picked ? 'The days you pick below have their own count: the note under them says how many of their hours the capacity did not run.' : null,
    ]
      .filter((paragraph): paragraph is string => paragraph !== null)
      .join('\n\n'),
  };
}

/** Readings left out of the hours: what they are, from Microsoft, and where the share they hold is said. */
export function explainSpikes(quality: BaselineQuality, scope: ReadingScope): Explanation {
  const n = quality.outliersExcluded;
  return {
    kind: 'measured',
    what: 'Spikes left out',
    source: `{Source}: readings above the limit. ${countedOver(scope)}`,
    how: `${plural(n, 'reading', 'readings')} of more than ${OUTLIER_PCT}% of the capacity ${n === 1 ? 'was' : 'were'} left out of the hourly averages. Microsoft bills the consumption a paused capacity still held (its smoothed use and overages) when it is paused, and the Capacity Metrics app shows it at one timepoint, far above 100%. It is real consumption, used earlier, so an average that leaves it out understates the load${
      scope.picked ? `: step 2 says what share of the days picked these readings hold and, from ${MATERIAL_SPIKE_SHARE_PCT}% of their consumption, offers a baseline that keeps it` : ''
    }. They are not counted in the minutes throttled either.`,
  };
}

/** The choice of baseline for the spikes: how the share is worked out, what each baseline does, and what rests on an assumption. */
export function explainSpikeChoice(input: { spikes: SpikeReport; sku: string }): Explanation {
  const { spikes, sku } = input;
  return {
    kind: 'calculated',
    what: 'Baseline for the spikes',
    source: `{Source}: the readings of this capacity above ${OUTLIER_PCT}% of it, in the days you picked. Microsoft Learn (Monitor a paused capacity): when a capacity is paused, the smoothed usage and the overages it still held are converted to utilization and billed, and the Capacity Metrics app shows them at one timepoint.`,
    how: [
      `Share: the CU-seconds of the ${plural(spikes.count, 'spike', 'spikes')} ÷ the CU-seconds of all the readings of the days you picked = ${formatPct(spikes.sharePct, 1)}. From ${MATERIAL_SPIKE_SHARE_PCT}% a baseline that leaves them out is too low by a quarter or more, as much as the what-if on the existing load in What moves the peak.`,
      'Leave them out (the default): the hours hold the other readings only, as read.',
      `Keep their consumption: each spike’s CU-seconds are spread evenly over the 24 hours of the day it was read in (÷ ${formatInt(TIMEPOINTS_PER_DAY)} timepoints, as a share of ${sku}) and added to every hour of that day. An hour the capacity did not run on a day takes the typical load of the days that ran it, and an hour it never ran in any of these days gets the spread alone, so the baseline holds all the consumption of the days. The busy day is taken over the days with their spikes in them. It adds about +${spikes.addedPct.toFixed(1)} points on an average hour.`,
      `The baseline in use ${spikes.mode === 'kept' ? 'keeps their consumption' : 'leaves them out'}.`,
    ].join('\n'),
    note: 'The even spread is an assumption: Microsoft Learn says when the consumption is billed (at the pause), not in which hour it was used, and Fabric smooths background use over 24 hours, so the planner spreads it over the 24 hours of the day it was read in. It keeps the total consumption of the days; it does not say in which hour it was used.',
  };
}

/** Minutes the capacity was throttled. */
export function explainThrottled(quality: BaselineQuality, scope: ReadingScope): Explanation {
  const rejected = quality.rejectedMinutes ?? 0;
  return {
    kind: 'measured',
    what: 'Minutes throttled',
    source: `{Source}: the delay and rejection levels of each 30-second reading. ${countedOver(scope)}`,
    how: `Readings at 100% delay × ${TIMEPOINT_SECONDS} seconds ÷ 60 = ${formatInt(quality.throttledMinutes)} minutes in these ${plural(scope.days, 'day', 'days')}, in which new interactive requests were delayed${
      rejected > 0 ? `. Readings at 100% rejection, the next stage, come to ${formatInt(rejected)} minutes: new interactive requests were turned away` : ''
    }. Readings above ${OUTLIER_PCT}% (the spikes) are not counted.`,
    note: [
      'The capacity was already throttled before any AI is added. Operations that it rejected never started, so they are left out of the cost of a query.',
      scope.picked ? 'These figures stay on the whole reading while the chart follows the days you pick: a quiet day picked does not hide that the capacity was throttled on others.' : null,
    ]
      .filter((paragraph): paragraph is string => paragraph !== null)
      .join('\n\n'),
  };
}

/** A reading taken on another size, converted to the current one. */
export function explainSizeChange(input: { sku: string; sampledCu: number | null; changed: boolean }): Explanation {
  return {
    kind: 'calculated',
    what: 'Readings converted to the current size',
    source: '{Source} records each reading as a share of the size the capacity had then.',
    how: input.changed
      ? `Each reading is turned into CU-seconds with the size it was taken on, then divided by what ${input.sku} holds in 30 seconds.`
      : `Read on ${input.sampledCu === null ? 'another size' : `${formatInt(input.sampledCu)} CU`}, shown as ${input.sku}: the CU-seconds used are divided by what ${input.sku} holds in 30 seconds.`,
  };
}

/** The sentences under the chart. */
export function explainPatterns(input: { sku: string; cus: number; ceilingPct: number }): Explanation {
  return {
    kind: 'calculated',
    what: 'What the load shows',
    source: `The 24 hourly values of the chart, your ${input.ceilingPct}% ceiling (Fine-tune) and the hours people will ask in (step 3).`,
    how: `Busiest: the hours around the peak that reach at least ${formatPct(BUSY_SHARE * 100)} of it. Quietest: the hours at or under ${formatPct(QUIET_SHARE * 100)} of the average. CU free: ${formatInt(input.cus)} CU × (${input.ceilingPct}% ceiling − the peak as a share of ${input.sku}) ÷ 100.`,
  };
}

/** Which day of the capacity's history is taken as the existing load. */
export function explainLoadMode(mode: BaselineMode): Explanation {
  return {
    kind: 'input',
    what: mode === 'busy' ? 'Busy day (P95)' : 'Typical day (average)',
    source: 'Your choice of which hourly line of the chart is the existing load.',
    how:
      mode === 'busy'
        ? 'Each hour takes the 95th percentile across the days: 1 day in 20 is busier. A cautious plan.'
        : 'Each hour takes the average across the days. Some days will be busier than this.',
    note: 'This is the existing load only. The busy day of the AI traffic is a separate choice, in Fine-tune.',
  };
}

/** What the load of the capacity is for in the forecast, and how the days chosen enter it. */
export function explainExistingLoad(source: BaselineSourceId = DEFAULT_SOURCE): Explanation {
  const fuam = source === 'fuam';
  return {
    kind: 'calculated',
    what: 'What this load is for',
    source: fuam
      ? 'FUAM: the 30-second readings of this capacity that its pipelines loaded, for the days you pick.'
      : '{Source}: the hourly load of this capacity over the days it holds, for the days you pick.',
    how: 'The forecast takes one 24-hour curve from those days, the same on every simulated day, adds the AI’s load to it hour by hour, and recommends the smallest size whose planning peak (the P95 of the days’ highest points, to start) stays under your ceiling (80% to start).',
    note: `Several days: the curve takes each hour’s 95th percentile across them (Busy day, the one to size on) or their average (Typical day, the expected case). One day: that day as it was, to test a day you worry about. Pick the days people will ask on: a quiet weekend makes the capacity look roomier than it will be. ${
      fuam
        ? 'The app reads FUAM with read-only DAX under your sign-in. FUAM is only as recent as its last refresh.'
        : `The app reads the Capacity Metrics model with read-only DAX under your sign-in. ${UNSUPPORTED_NOTICE} If the read breaks, read FUAM instead or enter the numbers by hand.`
    }`,
  };
}

/** The average and the peak the plan will use once the reading is applied. */
export function explainPlannedLoad(input: { mode: BaselineMode; avgPct: number; peakPct: number; peakHour: number; sku: string }): Explanation {
  const line = input.mode === 'busy' ? 'busy day (P95)' : 'average';
  return {
    kind: 'calculated',
    what: 'The load the plan will use',
    source: `The ${line} line of the chart above, which you chose, from the {source} reading.`,
    how: `Average ${formatPct(input.avgPct, 1)}: the mean of the 24 hourly values of the ${line} line. Peak ${formatPct(input.peakPct, 1)}: the highest of them, at ${String(input.peakHour).padStart(2, '0')}:00. Both are shares of ${input.sku}.`,
  };
}

/** What the status line says about a reading: its average and its busy-day peak. */
export function explainReadSummary(input: { days: number; avgPct: number; peakPct: number }): Explanation {
  return {
    kind: 'measured',
    what: 'Summary of the reading',
    source: `{Source}, the last ${plural(input.days, 'day', 'days')}.`,
    how: `Average ${formatPct(input.avgPct, 1)}: the mean of the 24 hourly averages. Busy-day peak ${formatPct(input.peakPct, 1)}: the highest of the 24 hourly values of the busy day (P95).`,
  };
}

/** The time zone the hours of the day follow. */
export function explainTimeZone(offsetHours: number): Explanation {
  return {
    kind: 'input',
    what: 'Time zone',
    source: 'Your choice; the planner starts from your browser’s offset.',
    how: `The readings are in UTC. Each is moved by ${offsetHours >= 0 ? '+' : ''}${offsetHours} hours, so the hours of the day on the chart and in the usage settings are local time.`,
  };
}

/** The number of days of history the reading covers. */
export function explainDaysToRead(days: number, source: BaselineSourceId = DEFAULT_SOURCE): Explanation {
  return {
    kind: 'input',
    what: 'Days to read',
    source:
      source === 'fuam'
        ? 'Your choice. FUAM keeps the readings its pipelines loaded, as far back as it has been refreshed: a day it did not load counts as no use.'
        : 'Your choice. The Capacity Metrics model keeps about two weeks of 30-second readings, so more than 14 days may be sparse.',
    how: `${plural(days, 'day', 'days')} of ${formatInt(TIMEPOINTS_PER_DAY)} readings each, read one day at a time. Every hour of the day appears once per day.`,
  };
}

/** The shape of an existing load that is typed by hand. */
export function explainByHandShape(preset: 'business' | 'night' | 'flat' | 'none' | 'custom'): Explanation {
  const how: Record<typeof preset, string> = {
    business: 'A smooth curve that peaks around 11:00 and reaches the average and the peak you give.',
    night: 'A smooth curve that peaks around 02:00, as scheduled refreshes do, and reaches the average and the peak you give.',
    flat: 'The same value every hour: your average.',
    none: 'No existing load: the capacity is new and dedicated to AI.',
    custom: 'The hourly values you entered, pasted or imported.',
  };
  return {
    kind: 'input',
    what: 'Shape of the existing load',
    source: 'Your choice. Nothing is read from Fabric when the numbers are entered by hand.',
    how: how[preset],
  };
}

/** The average or the peak of a load typed by hand. */
export function explainByHandLoad(field: 'avg' | 'peak'): Explanation {
  return {
    kind: 'input',
    what: field === 'avg' ? 'Average utilization' : 'Peak utilization',
    source: 'You typed it, or imported it from Fabric (Import from Fabric…).',
    how:
      field === 'avg'
        ? 'The mean of the 24 hourly values, as a share of the capacity. The planner draws the day around it.'
        : 'The highest of the 24 hourly values, as a share of the capacity. A value above 100% means the capacity was over its size.',
  };
}

/** The 24 values of a load typed by hand. */
export function explainByHandHourly(): Explanation {
  return {
    kind: 'input',
    what: 'Hourly utilization',
    source: 'You typed or pasted them, or imported them from Fabric.',
    how: 'Each hour’s utilization as a share of the capacity’s size. Use the hourly P95 from the Capacity Metrics app for a cautious plan, or the hourly average for an expected one.',
  };
}
