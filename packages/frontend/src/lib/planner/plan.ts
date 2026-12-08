import { baselineBackgroundSeries, baselineSeries } from './baseline';
import { borderlineOf, type Borderline } from './borderline';
import { SENSITIVITY_SWING, SKUS, TIMEPOINT_SECONDS, TIMEPOINTS_PER_DAY, getSku } from './constants';
import { evaluateSku, type Scaling } from './evaluate';
import { quantileSorted } from './rng';
import type {
  AddedLoad,
  CurveData,
  Policy,
  Scenario,
  SensitivityRow,
  Simulation,
  SkuMetrics,
} from './types';

export type Confidence = 'starter' | 'mixed' | 'calibrated';

export interface PlanResult {
  focusSku: string;
  metrics: SkuMetrics[];
  current: SkuMetrics;
  recommended: SkuMetrics | null;
  added: AddedLoad;
  curve: CurveData;
  /** Largest adoption multiplier the focus SKU absorbs within policy, capped at 64. */
  headroomScale: number;
  headroomUsers: number;
  /** The same multiplier for the recommended SKU: how far the planned AI load can grow before the recommendation stops holding. Null when no SKU fits. */
  recommendedHeadroom: number | null;
  /** The margin on the AI's CU-seconds that every figure of this plan includes, in percent. 0 when the plan has none. */
  aiMarginPct: number;
  /**
   * Set when the recommended size's planning peak is within twice the forecast's own error of the ceiling: another
   * forecast of the same plan, from other random days, could need the next size up, which is the safer choice.
   */
  borderline: Borderline | null;
  sensitivity: SensitivityRow[];
  confidence: Confidence;
  runs: number;
  notes: string[];
}

const SCALE_CAP = 64;
const SWING = SENSITIVITY_SWING;
const BUCKET_TIMEPOINTS = 10;

export function evaluateAll(
  simulation: Simulation,
  baseline: Float64Array,
  policy: Pick<Policy, 'ceilingPct' | 'percentile'>,
  scaling?: Scaling,
  baselineBackground?: Float64Array
): SkuMetrics[] {
  return SKUS.map((sku) =>
    evaluateSku({ simulation, baseline, baselineBackground, skuName: sku.name, cus: sku.cus, policy, scaling })
  );
}

/** Smallest capacity at or above `startSku` that meets the policy. */
export function pickRecommended(
  metrics: SkuMetrics[],
  startSku: string | null
): SkuMetrics | null {
  const startIndex = startSku ? Math.max(0, SKUS.findIndex((s) => s.name === startSku)) : 0;
  return metrics.slice(startIndex).find((m) => m.verdict === 'ok') ?? null;
}

function mean(values: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i];
  return values.length === 0 ? 0 : sum / values.length;
}

export function addedLoad(simulation: Simulation, percentile: number): AddedLoad {
  const interactiveTotal = mean(simulation.interactiveTotal);
  const backgroundTotal = mean(simulation.backgroundTotal);
  const onDemandTotal = simulation.onDemandTotal ? mean(simulation.onDemandTotal) : undefined;
  const dayCuSeconds = TIMEPOINTS_PER_DAY * TIMEPOINT_SECONDS;

  const peaks = new Float64Array(simulation.runs);
  for (let run = 0; run < simulation.runs; run += 1) {
    const background = simulation.backgroundPerTimepoint[run];
    const series = simulation.interactive[run];
    let max = 0;
    for (let t = 0; t < TIMEPOINTS_PER_DAY; t += 1) {
      const value = series[t] + background;
      if (value > max) max = value;
    }
    peaks[run] = max / TIMEPOINT_SECONDS;
  }
  peaks.sort();

  return {
    dailyQuestions: mean(simulation.questions),
    interactiveCuSecondsPerDay: interactiveTotal,
    backgroundCuSecondsPerDay: backgroundTotal,
    averageCu: (interactiveTotal + backgroundTotal) / dayCuSeconds,
    interactiveAverageCu: interactiveTotal / dayCuSeconds,
    backgroundAverageCu: backgroundTotal / dayCuSeconds,
    ...(onDemandTotal !== undefined ? { onDemandCuSecondsPerDay: onDemandTotal } : {}),
    peakCu: quantileSorted(peaks, percentile),
  };
}

/** Largest multiple of the planned adoption a SKU absorbs while staying within policy. */
export function maxAdoptionScale(
  simulation: Simulation,
  baseline: Float64Array,
  skuName: string,
  policy: Pick<Policy, 'ceilingPct' | 'percentile'>,
  baselineBackground?: Float64Array
): number {
  const { cus } = getSku(skuName);
  const fits = (scale: number) =>
    evaluateSku({ simulation, baseline, baselineBackground, skuName, cus, policy, scaling: { ai: scale } })
      .verdict === 'ok';

  if (!fits(0)) return 0;
  if (fits(SCALE_CAP)) return SCALE_CAP;
  let low = 0;
  let high = SCALE_CAP;
  for (let i = 0; i < 22; i += 1) {
    const mid = (low + high) / 2;
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return low;
}

export function sensitivityRows(
  simulation: Simulation,
  baseline: Float64Array,
  skuName: string,
  policy: Pick<Policy, 'ceilingPct' | 'percentile'>,
  includeTokens: boolean,
  baselineBackground?: Float64Array
): SensitivityRow[] {
  const { cus } = getSku(skuName);
  const peak = (scaling?: Scaling) =>
    evaluateSku({ simulation, baseline, baselineBackground, skuName, cus, policy, scaling }).planningPeakPct;
  const base = peak();
  const swing = (scaling: (factor: number) => Scaling, label: string, id: string) => ({
    id,
    label,
    lowDelta: peak(scaling(1 - SWING)) - base,
    highDelta: peak(scaling(1 + SWING)) - base,
  });

  const rows: SensitivityRow[] = [
    swing((f) => ({ ai: f }), 'Question volume', 'volume'),
    swing((f) => ({ interactive: f }), 'DAX cost per question', 'dax'),
    swing((f) => ({ baseline: f }), 'Existing capacity load', 'baseline'),
  ];
  if (includeTokens) rows.push(swing((f) => ({ background: f }), 'Data agent cost per question', 'agent'));

  return rows.sort(
    (a, b) =>
      Math.abs(b.highDelta - b.lowDelta) - Math.abs(a.highDelta - a.lowDelta)
  );
}

/** Time-of-day view in 5-minute buckets, in CUs so any SKU can be overlaid. */
export function buildCurve(
  simulation: Simulation,
  baseline: Float64Array,
  percentile: number
): CurveData {
  const buckets = TIMEPOINTS_PER_DAY / BUCKET_TIMEPOINTS;
  const runs = simulation.runs;
  const hours: number[] = [];
  const baselineCu: number[] = [];
  const interactiveCu: number[] = [];
  const backgroundCu: number[] = [];
  const totalPlanningCu: number[] = [];

  const background = Float64Array.from(simulation.backgroundPerTimepoint).sort();
  const backgroundMedian = quantileSorted(background, 0.5) / TIMEPOINT_SECONDS;
  const bucketMeans = new Float64Array(runs);
  const bucketPeaks = new Float64Array(runs);

  for (let b = 0; b < buckets; b += 1) {
    const from = b * BUCKET_TIMEPOINTS;
    const to = from + BUCKET_TIMEPOINTS;
    hours.push((from * TIMEPOINT_SECONDS) / 3600);

    let baselineSum = 0;
    for (let t = from; t < to; t += 1) baselineSum += baseline[t];
    baselineCu.push(baselineSum / BUCKET_TIMEPOINTS / TIMEPOINT_SECONDS);

    for (let run = 0; run < runs; run += 1) {
      const series = simulation.interactive[run];
      const flat = simulation.backgroundPerTimepoint[run];
      let sum = 0;
      let peak = 0;
      for (let t = from; t < to; t += 1) {
        sum += series[t];
        const total = baseline[t] + series[t] + flat;
        if (total > peak) peak = total;
      }
      bucketMeans[run] = sum / BUCKET_TIMEPOINTS;
      bucketPeaks[run] = peak;
    }
    bucketMeans.sort();
    bucketPeaks.sort();
    interactiveCu.push(quantileSorted(bucketMeans, 0.5) / TIMEPOINT_SECONDS);
    backgroundCu.push(backgroundMedian);
    totalPlanningCu.push(quantileSorted(bucketPeaks, percentile) / TIMEPOINT_SECONDS);
  }

  return { hours, baselineCu, interactiveCu, backgroundCu, totalPlanningCu };
}

function confidenceOf(scenario: Scenario): Confidence {
  const used = scenario.workloads
    .map((w) => scenario.profiles.find((p) => p.id === w.profileId))
    .filter((p): p is NonNullable<typeof p> => p !== undefined);
  if (used.length === 0) return 'starter';
  const empirical = used.filter((p) => p.kind === 'empirical').length;
  if (empirical === used.length) return 'calibrated';
  return empirical === 0 ? 'starter' : 'mixed';
}

/**
 * The simulation with the AI's CU-seconds raised by a margin, in percent. Every series is multiplied, so the sizing, the
 * headroom, the sensitivity and the charts all plan with the padded cost. It is done here and not inside `simulate`, so
 * changing the margin does not run the Monte Carlo again. 0 returns the simulation itself.
 */
export function withAiMargin(simulation: Simulation, marginPct: number): Simulation {
  const factor = 1 + (Number.isFinite(marginPct) ? Math.max(0, marginPct) : 0) / 100;
  if (factor === 1) return simulation;
  const padded = (values: Float64Array) => values.map((value) => value * factor);
  return {
    ...simulation,
    interactive: simulation.interactive.map((series) => padded(series)),
    backgroundPerTimepoint: padded(simulation.backgroundPerTimepoint),
    interactiveTotal: padded(simulation.interactiveTotal),
    backgroundTotal: padded(simulation.backgroundTotal),
    ...(simulation.onDemandTotal ? { onDemandTotal: padded(simulation.onDemandTotal) } : {}),
  };
}

export function buildPlan(
  scenario: Scenario,
  simulations: Simulation[],
  requestedFocus?: string | null
): PlanResult {
  const baseline = baselineSeries(scenario.baseline);
  const background = baselineBackgroundSeries(scenario.baseline);
  const { policy } = scenario;
  const aiMarginPct = Number.isFinite(policy.aiMarginPct) ? Math.max(0, policy.aiMarginPct) : 0;
  const full = withAiMargin(simulations.find((s) => Math.abs(s.scale - 1) < 1e-6) ?? simulations[0], aiMarginPct);

  const metrics = evaluateAll(full, baseline, policy, undefined, background);
  const dedicated = scenario.baseline.preset === 'none';
  const current = metrics.find((m) => m.sku === scenario.baseline.currentSku) ?? metrics[0];
  const recommended = pickRecommended(metrics, dedicated ? null : current.sku);

  const validFocus = metrics.some((m) => m.sku === requestedFocus) ? requestedFocus : null;
  const focusSku = validFocus ?? (dedicated ? (recommended?.sku ?? current.sku) : current.sku);

  const totalUsers = scenario.workloads.reduce((sum, w) => sum + w.dailyActiveUsers, 0);
  const headroomScale = maxAdoptionScale(full, baseline, focusSku, policy, background);
  const recommendedHeadroom = recommended ? (recommended.sku === focusSku ? headroomScale : maxAdoptionScale(full, baseline, recommended.sku, policy, background)) : null;

  // An agent billed on demand is not on the capacity: moving its cost moves nothing here, so it is not a driver.
  const includeTokens = scenario.workloads.some(
    (w) => w.mode === 'data-agent' && w.agentOnThisCapacity && w.agentOnDemand !== true
  );

  const notes: string[] = [];
  const focus = metrics.find((m) => m.sku === focusSku) ?? current;
  const added = addedLoad(full, policy.percentile);
  if (focus.baselinePeakPct > policy.ceilingPct) {
    notes.push(
      `Existing load alone peaks at ${focus.baselinePeakPct.toFixed(0)}% of ${focus.sku}, above the ${policy.ceilingPct}% ceiling.`
    );
  }
  if (full.runs < scenario.policy.runs) {
    notes.push(`Simulated ${full.runs} days instead of ${scenario.policy.runs} to keep a large scenario responsive.`);
  }

  return {
    focusSku,
    metrics,
    current,
    recommended,
    added,
    curve: buildCurve(full, baseline, policy.percentile),
    headroomScale,
    headroomUsers: Math.round(totalUsers * headroomScale),
    recommendedHeadroom,
    aiMarginPct,
    borderline: borderlineOf(metrics, recommended, policy, full.runs, added.peakCu),
    sensitivity: sensitivityRows(full, baseline, focusSku, policy, includeTokens, background),
    confidence: confidenceOf(scenario),
    runs: full.runs,
    notes,
  };
}
