import { quantileSorted } from './rng';
import type { SkuMetrics } from './types';

/** Days in the month the projection stands for. */
export const MONTH_DAYS = 30;

export interface MonthDay {
  /** 1 is the busiest day of the month. */
  rank: number;
  /** Peak utilization of the capacity on that day, with AI added, in percent. */
  peakPct: number;
}

export interface MonthView {
  sku: string;
  /** The days of a typical month, busiest first. */
  days: MonthDay[];
  /** Peak utilization of the existing load alone, in percent: the same on every day. */
  existingPeakPct: number;
  ceilingPct: number;
  /** Days of a month, not rounded, that go over the ceiling, see delayed interactive requests, or see rejected ones. */
  overCeilingDays: number;
  delayedDays: number;
  rejectedDays: number;
}

function shareAbove(sortedAscending: readonly number[], limit: number): number {
  if (sortedAscending.length === 0) return 0;
  let low = 0;
  let high = sortedAscending.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sortedAscending[mid] > limit) high = mid;
    else low = mid + 1;
  }
  return (sortedAscending.length - low) / sortedAscending.length;
}

/**
 * A typical month on one capacity, from the simulated days. The days of the simulation do not depend on each other
 * (a day does not know which weekday it is), so a month is not a sequence but a spread: the 30 days sit at evenly
 * spaced places of the distribution of daily peaks, busiest first, and the number of days over the ceiling follows
 * from the share of simulated days that are.
 */
export function monthOf(metrics: SkuMetrics, ceilingPct: number): MonthView {
  const peaks = metrics.peaksPct;
  const days: MonthDay[] = [];
  for (let i = 0; i < MONTH_DAYS; i += 1) {
    // Rank 1 is the busiest day: the one at the top of the distribution.
    const p = 1 - (i + 0.5) / MONTH_DAYS;
    days.push({ rank: i + 1, peakPct: quantileSorted(peaks, p) });
  }
  return {
    sku: metrics.sku,
    days,
    existingPeakPct: metrics.baselinePeakPct,
    ceilingPct,
    overCeilingDays: MONTH_DAYS * shareAbove(peaks, ceilingPct),
    delayedDays: MONTH_DAYS * metrics.pDelay,
    rejectedDays: MONTH_DAYS * metrics.pRejection,
  };
}

/** A count of days to say out loud: whole, and never a plain zero for a risk that exists. */
function daysText(days: number): string {
  const whole = Math.round(days);
  if (whole === 0) return 'fewer than 1 day';
  return whole === 1 ? '1 day' : `${whole} days`;
}

/** What the month comes to, in a sentence. */
export function monthSummary(view: MonthView): string {
  const { ceilingPct } = view;
  const over = Math.round(view.overCeilingDays);
  if (view.overCeilingDays <= 0) return `No day of a typical month goes over the ${ceilingPct}% ceiling.`;

  const lead =
    over === 0
      ? `Fewer than 1 day of a typical month goes over the ${ceilingPct}% ceiling`
      : `About ${over} of ${MONTH_DAYS} days ${over === 1 ? 'goes' : 'go'} over the ${ceilingPct}% ceiling`;
  const trouble: string[] = [];
  if (view.delayedDays > 0) trouble.push(`${daysText(view.delayedDays)} with delayed requests`);
  if (view.rejectedDays > 0) trouble.push(`${daysText(view.rejectedDays)} with rejected requests`);
  return trouble.length > 0 ? `${lead}, and ${trouble.join(' and ')}.` : `${lead}.`;
}
