import { BORDERLINE_ERRORS, SKUS, peakNoisePts } from './constants';
import { formatPct } from './format';
import type { Policy, SkuMetrics } from './types';

/**
 * A recommendation whose planning peak lies within the forecast's own error of the ceiling. The forecast simulates a
 * number of random days, so its planning peak is known to about `errorPts`; a peak less than `BORDERLINE_ERRORS` of
 * those under the ceiling can be over it in another forecast of the same plan, and the smallest size within policy then
 * depends on the random days. The next size up, `saferSku`, is the safer choice.
 */
export interface Borderline {
  /** The recommended size, and its planning peak. */
  sku: string;
  planningPeakPct: number;
  ceilingPct: number;
  /** One standard deviation of the planning peak on this size and for this many days, in points of the capacity. */
  errorPts: number;
  /** How near the ceiling a peak has to be to be called borderline, in points: `BORDERLINE_ERRORS` errors. */
  withinPts: number;
  /** The next size up and its planning peak. Null when the recommended size is the largest. */
  saferSku: string | null;
  saferPeakPct: number | null;
}

/**
 * The error of the forecast's planning peak on a size, in points of it: the error the forecast states (`peakNoisePts`), of
 * the AI's own planning peak, which is what the random days are of, at the percentile the plan is sized on. `aiPeakCu` is
 * that peak in CU (`AddedLoad.peakCu`).
 */
export function forecastErrorPts(runs: number, aiPeakCu: number, cus: number, percentile: number): number {
  return peakNoisePts(runs, (Math.max(0, aiPeakCu) / cus) * 100, percentile);
}

/** Whether the recommendation is borderline, from the metrics of every size, the policy, the days simulated and the AI's planning peak in CU. */
export function borderlineOf(
  metrics: readonly SkuMetrics[],
  recommended: SkuMetrics | null,
  policy: Pick<Policy, 'ceilingPct' | 'percentile'>,
  runs: number,
  aiPeakCu: number
): Borderline | null {
  if (!recommended) return null;
  const errorPts = forecastErrorPts(runs, aiPeakCu, recommended.cus, policy.percentile);
  const withinPts = BORDERLINE_ERRORS * errorPts;
  if (policy.ceilingPct - recommended.planningPeakPct > withinPts) return null;
  const index = SKUS.findIndex((s) => s.name === recommended.sku);
  const safer = index >= 0 ? (SKUS[index + 1] ?? null) : null;
  const saferMetrics = safer ? (metrics.find((m) => m.sku === safer.name) ?? null) : null;
  return {
    sku: recommended.sku,
    planningPeakPct: recommended.planningPeakPct,
    ceilingPct: policy.ceilingPct,
    errorPts,
    withinPts,
    saferSku: safer?.name ?? null,
    saferPeakPct: saferMetrics?.planningPeakPct ?? null,
  };
}

/** The sentence that says the plan is borderline, in words, for the summary, the Advisor and the verdict. */
export function describeBorderline(b: Borderline, percentile: number): string {
  const p = Math.round(percentile * 100);
  const peak = `The P${p} peak on ${b.sku} is ${formatPct(b.planningPeakPct, 1)}, within ${b.withinPts.toFixed(1)} points of your ${formatPct(b.ceilingPct)} ceiling: twice the forecast’s own error, which is about ${b.errorPts.toFixed(1)} points (one standard deviation) from one forecast of the plan to another. Another forecast, from other random days, could need a larger capacity.`;
  const safer =
    b.saferSku === null
      ? `There is no larger capacity to name than ${b.sku}.`
      : `${b.saferSku} is the safer choice${b.saferPeakPct === null ? '' : ` (P${p} peak ${formatPct(b.saferPeakPct, 1)})`}.`;
  return `${peak} ${safer}`;
}

/** The short form, for a headline: what to do about it. */
export function borderlineAdvice(b: Borderline): string {
  return b.saferSku === null ? 'Borderline: there is no larger capacity to name.' : `Borderline: ${b.saferSku} is the safer choice.`;
}
