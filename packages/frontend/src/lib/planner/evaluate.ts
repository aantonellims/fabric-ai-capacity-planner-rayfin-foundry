import {
  DELAY_WINDOW_TIMEPOINTS,
  DEFAULT_BACKGROUND_SHARE_PCT,
  INTERACTIVE_TAIL_TIMEPOINTS,
  REJECTION_WINDOW_TIMEPOINTS,
  TIMEPOINT_SECONDS,
  TIMEPOINTS_PER_DAY,
} from './constants';
import { quantileSorted } from './rng';
import type { Policy, Simulation, SkuMetrics, Verdict } from './types';

/** Multipliers that let one simulation answer what-if questions without re-running it. */
export interface Scaling {
  /** Both interactive (DAX) and background (tokens) AI load. */
  ai?: number;
  interactive?: number;
  background?: number;
  baseline?: number;
}

export interface EvaluationInput {
  simulation: Simulation;
  /** Existing load in CU seconds per timepoint, already in absolute units. */
  baseline: Float64Array;
  /**
   * The background part of `baseline`, in the same units. Background use is smoothed over 24 hours, so it is already
   * scheduled into the next hour: it uses up the capacity of the next 10 and 60 minutes. Absent, half of the load is
   * taken as background.
   */
  baselineBackground?: Float64Array;
  skuName: string;
  cus: number;
  policy: Pick<Policy, 'ceilingPct' | 'percentile'>;
  scaling?: Scaling;
}

interface RunResult {
  peak: number;
  average: number;
  timepointsOver: number;
  maxDebtMinutes: number;
  /** Timepoints in which the capacity of the next 10 minutes (and of the next 60) was already used up. */
  delayTimepoints: number;
  rejectionTimepoints: number;
}

/**
 * One simulated day. Usage above 100% is borrowed from the future: the carry-forward (`debt`) grows by what a
 * timepoint uses beyond its capacity and burns down when a timepoint has room. Fabric throttles on the capacity of
 * the next 10 minutes (new interactive requests are delayed), the next 60 (rejected) and the next 24 hours: it is
 * used up when the carry-forward plus what smoothing already scheduled into that window fills it. Background use
 * is scheduled for the whole window; interactive use only for the tail of its five minutes. That reproduces the
 * throttling the Capacity Metrics app recorded on a real capacity (98% of its delayed minutes, 99.5% of its
 * rejecting ones), where counting the carry-forward alone found half and a tenth of them.
 */
function evaluateRun(
  interactive: Float64Array,
  backgroundPerTimepoint: number,
  baseline: Float64Array,
  baselineBackground: Float64Array | undefined,
  cus: number,
  interactiveScale: number,
  backgroundScale: number,
  baselineScale: number
): RunResult {
  const capacity = cus * TIMEPOINT_SECONDS;
  const aiBackground = backgroundPerTimepoint * backgroundScale;
  const assumedShare = DEFAULT_BACKGROUND_SHARE_PCT / 100;
  // The use that fills the capacity of the next 10 minutes, and of the next 60.
  const delayLimit = DELAY_WINDOW_TIMEPOINTS * capacity;
  const rejectionLimit = REJECTION_WINDOW_TIMEPOINTS * capacity;

  // First pass finds the overage already carried into the start of the day.
  let debt = 0;
  for (let t = 0; t < TIMEPOINTS_PER_DAY; t += 1) {
    debt += baseline[t] * baselineScale + interactive[t] * interactiveScale + aiBackground - capacity;
    if (debt < 0) debt = 0;
  }

  let peakUsed = 0;
  let sum = 0;
  let over = 0;
  let delayed = 0;
  let rejecting = 0;
  let maxDebt = debt;
  for (let t = 0; t < TIMEPOINTS_PER_DAY; t += 1) {
    const existing = baseline[t] * baselineScale;
    const existingBackground = baselineBackground ? baselineBackground[t] * baselineScale : existing * assumedShare;
    const background = existingBackground + aiBackground;
    const live = existing - existingBackground + interactive[t] * interactiveScale;
    const used = background + live;
    sum += used;
    if (used > peakUsed) peakUsed = used;
    if (used > capacity) over += 1;
    debt += used - capacity;
    if (debt < 0) debt = 0;
    if (debt > maxDebt) maxDebt = debt;

    // Already spoken for: the carry-forward, the tail of the interactive smoothing, and the background use, which is
    // scheduled for the whole window.
    const spoken = debt + INTERACTIVE_TAIL_TIMEPOINTS * live;
    if (spoken + DELAY_WINDOW_TIMEPOINTS * background >= delayLimit) delayed += 1;
    if (spoken + REJECTION_WINDOW_TIMEPOINTS * background >= rejectionLimit) rejecting += 1;
  }

  return {
    peak: (peakUsed / capacity) * 100,
    average: (sum / (TIMEPOINTS_PER_DAY * capacity)) * 100,
    timepointsOver: over,
    // Minutes of future capacity already consumed, the unit the throttling stages use.
    maxDebtMinutes: maxDebt / (cus * 60),
    delayTimepoints: delayed,
    rejectionTimepoints: rejecting,
  };
}

export function judge(
  planningPeakPct: number,
  pDelay: number,
  ceilingPct: number
): Verdict {
  if (planningPeakPct <= ceilingPct && pDelay <= 0.01) return 'ok';
  if (pDelay <= 0.05) return 'tight';
  return 'insufficient';
}

export function evaluateSku(input: EvaluationInput): SkuMetrics {
  const { simulation, baseline, baselineBackground, cus, skuName, policy } = input;
  const scaling = input.scaling ?? {};
  const ai = scaling.ai ?? 1;
  const interactiveScale = (scaling.interactive ?? 1) * ai;
  const backgroundScale = (scaling.background ?? 1) * ai;
  const baselineScale = scaling.baseline ?? 1;

  const runs = simulation.runs;
  const peaks = new Float64Array(runs);
  let averageSum = 0;
  let overSum = 0;
  let delays = 0;
  let rejections = 0;
  let delayedTimepoints = 0;
  let rejectingTimepoints = 0;
  const debts = new Float64Array(runs);

  for (let run = 0; run < runs; run += 1) {
    const result = evaluateRun(
      simulation.interactive[run],
      simulation.backgroundPerTimepoint[run],
      baseline,
      baselineBackground,
      cus,
      interactiveScale,
      backgroundScale,
      baselineScale
    );
    peaks[run] = result.peak;
    debts[run] = result.maxDebtMinutes;
    averageSum += result.average;
    overSum += result.timepointsOver;
    if (result.delayTimepoints > 0) delays += 1;
    if (result.rejectionTimepoints > 0) rejections += 1;
    delayedTimepoints += result.delayTimepoints;
    rejectingTimepoints += result.rejectionTimepoints;
  }

  peaks.sort();
  debts.sort();
  const planningPeak = quantileSorted(peaks, policy.percentile);
  const pDelay = delays / runs;

  let baselineSum = 0;
  let baselineMax = 0;
  for (let t = 0; t < TIMEPOINTS_PER_DAY; t += 1) {
    const value = baseline[t] * baselineScale;
    baselineSum += value;
    if (value > baselineMax) baselineMax = value;
  }
  const capacity = cus * TIMEPOINT_SECONDS;

  return {
    sku: skuName,
    cus,
    peaksPct: Array.from(peaks),
    planningPeakPct: planningPeak,
    medianPeakPct: quantileSorted(peaks, 0.5),
    avgUtilPct: averageSum / runs,
    baselineAvgPct: (baselineSum / TIMEPOINTS_PER_DAY / capacity) * 100,
    baselinePeakPct: (baselineMax / capacity) * 100,
    pDelay,
    pRejection: rejections / runs,
    maxDebtMinutesP95: quantileSorted(debts, 0.95),
    minutesOverCapacity: (overSum / runs) * (TIMEPOINT_SECONDS / 60),
    minutesDelayed: (delayedTimepoints / runs) * (TIMEPOINT_SECONDS / 60),
    minutesRejecting: (rejectingTimepoints / runs) * (TIMEPOINT_SECONDS / 60),
    verdict: judge(planningPeak, pDelay, policy.ceilingPct),
  };
}
