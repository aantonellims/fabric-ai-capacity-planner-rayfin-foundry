import type { BaselineQuality, BaselineToolResult, CapacityBaseline } from '@/lib/advisor/contracts';
import { formatPct } from '@/lib/planner/format';
import type { Baseline } from '@/lib/planner/types';

import { dateLabel, loadProfile, readingSpikes, type DayChoice, type LoadProfile, type SpikeReport } from './days';
import type { BaselineFetchResult } from './types';

const round1 = (value: number): number => Math.round(value * 10) / 10;

export type BaselineMode = 'busy' | 'typical';

/**
 * The planner's existing load from a read baseline. `busy` uses the hourly 95th percentile across days
 * (a cautious plan), `typical` the hourly average. `choice` limits both to the days the admin chose, when the
 * reading holds the hours of each day: one day as it was gives its own hours either way. With `choice.spikes` set to
 * 'kept', the consumption of the readings above 500% is in the hours (see `loadProfile`). When the days hold such
 * readings, the baseline says how many, what they hold and which baseline it is. Growth is left at zero: it is a
 * planning assumption.
 */
export function toPlannerBaseline(b: CapacityBaseline, mode: BaselineMode = 'busy', choice?: DayChoice): Baseline {
  const profile = choice === undefined ? null : loadProfile(b, choice);
  const hourly = profile ? (mode === 'busy' ? profile.p95 : profile.avg) : mode === 'busy' ? b.hourlyP95Pct : b.hourlyAvgPct;
  const hourlyPct = hourly.map((value) => Math.min(Math.max(round1(value), 0), 1000));
  const spikes = profile ? profile.spikes : readingSpikes(b);
  return {
    currentSku: b.currentSku,
    preset: 'custom',
    avgPct: round1(hourlyPct.reduce((sum, value) => sum + value, 0) / (hourlyPct.length || 1)),
    peakPct: Math.max(...hourlyPct),
    hourlyPct,
    ...(profile?.selectable && profile.backgroundSharePct ? { backgroundSharePct: profile.backgroundSharePct } : {}),
    ...(spikes && spikes.count > 0 ? { spikes } : {}),
    growthPct: 0,
  };
}

/** "330 days" or "50 hours": how old a reading is, for a sentence. */
export function describeAge(hours: number): string {
  if (hours >= 72) return `${Math.round(hours / 24)} days`;
  const whole = Math.round(hours);
  return `${whole} ${whole === 1 ? 'hour' : 'hours'}`;
}

function sentence(clauses: string[]): string {
  const joined =
    clauses.length > 1
      ? `${clauses.slice(0, -1).join(', ')} and ${clauses[clauses.length - 1]}`
      : clauses[0];
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.`;
}

/** What a reading above 500% is, in the sentence about the limits of a reading: how many, in which days, what they hold, and what the baseline does with them. */
function spikeClause(quality: BaselineQuality, spikes: SpikeReport | null | undefined): string | null {
  const noun = (n: number) => `pause or resume ${n === 1 ? 'spike' : 'spikes'}`;
  if (!spikes) {
    const n = quality.outliersExcluded;
    return n > 0 ? `${n} ${noun(n)} ${n === 1 ? 'was' : 'were'} left out` : null;
  }
  if (spikes.count === 0) {
    const n = quality.outliersExcluded;
    return n > 0 ? `${n} ${noun(n)} in the reading ${n === 1 ? 'was' : 'were'} left out, none of them in the days these figures are of` : null;
  }
  const n = spikes.count;
  const held = `${n} ${noun(n)}, holding ${formatPct(spikes.sharePct, 1)} of the consumption of the days these figures are of,`;
  if (spikes.mode === 'kept') return `${held} ${n === 1 ? 'is' : 'are'} counted: spread over the 24 hours of the day each was read in`;
  return `${held} ${n === 1 ? 'was' : 'were'} left out${spikes.material ? ', so the existing load is understated (a baseline that keeps that consumption is offered when the load is read in step 2)' : ''}`;
}

/**
 * One plain sentence about what limits the reading, or null when there is nothing to say. `spikes` are the readings above
 * 500% of the days the figures are of: without it, the count of the reading is said.
 */
export function baselineCaveat(quality: BaselineQuality, currentSku: string, spikes?: SpikeReport | null): string | null {
  const clauses: string[] = [];
  if (quality.flags.includes('no-data')) clauses.push('no readings were found for this period');
  if (quality.stale && quality.ageHours !== null) clauses.push(`data is ${describeAge(quality.ageHours)} old`);
  if (quality.flags.includes('sparse')) {
    clauses.push(`only ${Math.round(quality.coveragePct)}% of the period has readings (a paused capacity writes none, and those hours are not counted as load)`);
  }
  if (quality.flags.includes('sku-changed')) {
    clauses.push(`the capacity changed size, so readings were converted to ${currentSku}`);
  }
  const spike = spikeClause(quality, spikes);
  if (spike !== null) clauses.push(spike);
  if (quality.throttledMinutes > 0) {
    const rejected = quality.rejectedMinutes ?? 0;
    clauses.push(
      `requests were delayed for about ${Math.round(quality.throttledMinutes)} minutes${rejected > 0 ? `, and new interactive requests were rejected for about ${Math.round(rejected)} of them` : ''}`
    );
  }
  if (quality.flags.includes('offset-assumed')) {
    clauses.push("the model's UTC offset could not be read, so its times were taken as UTC");
  }
  return clauses.length === 0 ? null : sentence(clauses);
}

/**
 * What the agent receives from get_capacity_baseline: the summary and the caveat, never the hourly arrays. With
 * `choice`, and a reading that holds the hours of each day, the summary is that of the days chosen and says which.
 */
export function toBaselineToolResult(r: BaselineFetchResult, choice?: DayChoice): BaselineToolResult {
  if (!r.ok) return { ok: false, code: r.code, message: r.message, remedy: r.remedy };
  const b = r.baseline;
  const profile = choice === undefined ? null : loadProfile(b, choice);
  const chosen = profile?.selectable && profile.days > 0 ? profile : null;
  const p95 = chosen?.p95 ?? b.hourlyP95Pct;
  const busiestHour = p95.reduce((best, value, hour, all) => (value > all[best] ? hour : best), 0);
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / (values.length || 1);
  const spikes = chosen ? chosen.spikes : readingSpikes(b);
  return {
    ok: true,
    source: b.source,
    capacityName: b.capacityName,
    currentSku: b.currentSku,
    windowFrom: b.window.from,
    windowTo: b.window.to,
    avgPct: round1(chosen ? mean(chosen.avg) : b.summary.avgPct),
    peakPct: round1(chosen ? Math.max(...chosen.p95) : b.summary.peakPct),
    busiestHour,
    ...(chosen ? { daysUsed: chosen.label } : {}),
    ...(spikes && spikes.count > 0
      ? { spikes: { count: spikes.count, sharePct: spikes.sharePct, material: spikes.material, baseline: spikes.mode, addedPct: spikes.addedPct } }
      : {}),
    quality: b.quality,
    caveat: [baselineCaveat(b.quality, b.currentSku, spikes), chosen ? movedDays(chosen) : null].filter((text): text is string => text !== null).join(' ') || null,
  };
}

/** The days picked on screen that this reading no longer holds, said once, with the days the figures are of instead. */
function movedDays(profile: LoadProfile): string | null {
  if (profile.missing.length === 0) return null;
  const names = profile.missing.map((date) => dateLabel(date));
  return `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} no longer in this reading, so the figures are of ${profile.label}.`;
}
