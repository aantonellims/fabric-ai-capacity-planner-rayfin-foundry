import type { BaselineQuality, BaselineToolResult, CapacityBaseline } from '@/lib/advisor/contracts';
import type { Baseline } from '@/lib/planner/types';

import { dateLabel, loadProfile, type DayChoice, type LoadProfile } from './days';
import type { BaselineFetchResult } from './types';

const round1 = (value: number): number => Math.round(value * 10) / 10;

export type BaselineMode = 'busy' | 'typical';

/**
 * The planner's existing load from a read baseline. `busy` uses the hourly 95th percentile across days
 * (a cautious plan), `typical` the hourly average. `choice` limits both to the days the admin chose, when the
 * reading holds the hours of each day: one day as it was gives its own hours either way. Growth is left at zero:
 * it is a planning assumption.
 */
export function toPlannerBaseline(b: CapacityBaseline, mode: BaselineMode = 'busy', choice?: DayChoice): Baseline {
  const profile = choice === undefined ? null : loadProfile(b, choice);
  const hourly = profile ? (mode === 'busy' ? profile.p95 : profile.avg) : mode === 'busy' ? b.hourlyP95Pct : b.hourlyAvgPct;
  const hourlyPct = hourly.map((value) => Math.min(Math.max(round1(value), 0), 1000));
  return {
    currentSku: b.currentSku,
    preset: 'custom',
    avgPct: round1(hourlyPct.reduce((sum, value) => sum + value, 0) / (hourlyPct.length || 1)),
    peakPct: Math.max(...hourlyPct),
    hourlyPct,
    ...(profile?.selectable && profile.backgroundSharePct ? { backgroundSharePct: profile.backgroundSharePct } : {}),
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

/** One plain sentence about what limits the reading, or null when there is nothing to say. */
export function baselineCaveat(quality: BaselineQuality, currentSku: string): string | null {
  const clauses: string[] = [];
  if (quality.flags.includes('no-data')) clauses.push('no readings were found for this period');
  if (quality.stale && quality.ageHours !== null) clauses.push(`data is ${describeAge(quality.ageHours)} old`);
  if (quality.flags.includes('sparse')) {
    clauses.push(`only ${Math.round(quality.coveragePct)}% of the period has readings (a paused capacity writes none, and those hours are not counted as load)`);
  }
  if (quality.flags.includes('sku-changed')) {
    clauses.push(`the capacity changed size, so readings were converted to ${currentSku}`);
  }
  if (quality.outliersExcluded > 0) {
    const n = quality.outliersExcluded;
    clauses.push(`${n} pause or resume ${n === 1 ? 'spike was' : 'spikes were'} left out`);
  }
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
    quality: b.quality,
    caveat: [baselineCaveat(b.quality, b.currentSku), chosen ? movedDays(chosen) : null].filter((text): text is string => text !== null).join(' ') || null,
  };
}

/** The days picked on screen that this reading no longer holds, said once, with the days the figures are of instead. */
function movedDays(profile: LoadProfile): string | null {
  if (profile.missing.length === 0) return null;
  const names = profile.missing.map((date) => dateLabel(date));
  return `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} no longer in this reading, so the figures are of ${profile.label}.`;
}
