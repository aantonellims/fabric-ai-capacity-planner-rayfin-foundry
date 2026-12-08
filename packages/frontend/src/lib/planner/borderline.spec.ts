import { describe, expect, it } from 'vitest';

import { borderlineAdvice, borderlineOf, describeBorderline } from './borderline';
import { BORDERLINE_ERRORS, PEAK_NOISE_PCT_AT_100_DAYS, SKUS, TIMEPOINTS_PER_DAY, TIMEPOINT_SECONDS, getSku, peakNoisePts } from './constants';
import { buildPlan, type PlanResult } from './plan';
import { defaultScenario } from './scenario';
import { buildSummary } from './summary';
import type { Scenario, Simulation, SkuMetrics } from './types';

/**
 * A plan whose planning peak is near the ceiling is a coin that the random days of the forecast toss: another set of
 * days can put it on the other side, and the smallest size within policy changes with it. The forecast says so, and names
 * the next size up as the safer choice. The edge is tested on its own, with the metrics made by hand, and through whole
 * plans built from days that are all the same, so that the planning peak of a size is exactly what the test says.
 *
 * The random days are the AI's, so the error is a share of the AI's own peak: with the AI alone on the capacity it is the
 * planning peak, with an existing load under it, it is only the AI's part of it.
 */

/** The metrics of every size for AI that peaks at `peakPct` of `on`: the peak of another size is in proportion. */
const metricsFor = (peakPct: number, on: string): SkuMetrics[] =>
  SKUS.map((sku) => {
    const peak = (peakPct * getSku(on).cus) / sku.cus;
    return {
      sku: sku.name,
      cus: sku.cus,
      peaksPct: [peak],
      planningPeakPct: peak,
      medianPeakPct: peak,
      avgUtilPct: peak / 2,
      baselineAvgPct: 0,
      baselinePeakPct: 0,
      pDelay: 0,
      pRejection: 0,
      maxDebtMinutesP95: 0,
      minutesOverCapacity: 0,
      minutesDelayed: 0,
      minutesRejecting: 0,
      verdict: peak <= 80 ? 'ok' : 'tight',
    };
  });

/** What the forecast recommends for it: the smallest size that is within policy, from `from` up. */
const recommendedFor = (metrics: SkuMetrics[], from = 'F2'): SkuMetrics | null => metrics.slice(SKUS.findIndex((s) => s.name === from)).find((m) => m.verdict === 'ok') ?? null;

/** `aiPct` is the AI's own planning peak as a share of `on`, when something else is under it: the AI alone by default. */
const borderlineAt = (peakPct: number, options: { on?: string; runs?: number; ceilingPct?: number; from?: string; aiPct?: number; percentile?: number } = {}) => {
  const on = options.on ?? 'F64';
  const metrics = metricsFor(peakPct, on);
  const aiPeakCu = ((options.aiPct ?? peakPct) * getSku(on).cus) / 100;
  return borderlineOf(metrics, recommendedFor(metrics, options.from ?? 'F64'), { ceilingPct: options.ceilingPct ?? 80, percentile: options.percentile ?? 0.95 }, options.runs ?? 100, aiPeakCu);
};

describe('the edge of a borderline plan', () => {
  // At 100 days the error is 4% of the AI's peak, and a plan is borderline within two of them: with the AI alone, a peak
  // x is borderline when 80 - x <= 0.08 x, from x = 74.07 up.
  const edge = 80 / (1 + BORDERLINE_ERRORS * (PEAK_NOISE_PCT_AT_100_DAYS / 100));

  it('is two errors of the forecast: 8% of the AI’s peak at 100 days', () => {
    expect(BORDERLINE_ERRORS).toBe(2);
    expect(edge).toBeCloseTo(74.074, 3);
  });

  it('marks a recommendation just inside the edge, under the ceiling', () => {
    expect(borderlineAt(edge + 0.01)).not.toBeNull();
  });

  it('does not mark one just outside it', () => {
    expect(borderlineAt(edge - 0.01)).toBeNull();
  });

  it('marks a recommendation right under the ceiling', () => {
    expect(borderlineAt(79.99)).not.toBeNull();
    expect(borderlineAt(79)).not.toBeNull();
  });

  it('does not mark a recommendation with room to spare', () => {
    expect(borderlineAt(60)).toBeNull();
    expect(borderlineAt(10)).toBeNull();
  });

  it('does not mark the next size up when the size below only just misses: the answer already has the room', () => {
    const metrics = metricsFor(80.4, 'F64');
    expect(metrics.find((m) => m.sku === 'F64')?.verdict).not.toBe('ok');
    expect(recommendedFor(metrics, 'F64')?.sku).toBe('F128');
    expect(borderlineAt(80.4)).toBeNull();
  });

  it('marks nothing when no single capacity fits', () => {
    const none = metricsFor(81, 'F2048');
    expect(recommendedFor(none)).toBeNull();
    expect(borderlineOf(none, null, { ceilingPct: 80, percentile: 0.95 }, 100, 1000)).toBeNull();
  });
});

describe('the error follows what the forecast knows', () => {
  it('is wider when fewer days were simulated: the same peak is borderline over 30 days and not over 100', () => {
    expect(borderlineAt(72, { runs: 100 })).toBeNull();
    expect(borderlineAt(72, { runs: 30 })).not.toBeNull();
    expect(borderlineAt(72, { runs: 30 })?.errorPts).toBeCloseTo(peakNoisePts(30, 72), 9);
  });

  it('is narrower with more days', () => {
    expect(borderlineAt(76, { runs: 100 })).not.toBeNull();
    expect(borderlineAt(76, { runs: 400 })).toBeNull();
  });

  it('follows the ceiling: a plan under a lower ceiling has a smaller peak, so a smaller error in points', () => {
    expect(borderlineAt(55.6, { ceilingPct: 60 })).not.toBeNull();
    expect(borderlineAt(55.5, { ceilingPct: 60 })).toBeNull();
    expect(borderlineAt(55.6, { ceilingPct: 60 })?.errorPts).toBeCloseTo(0.04 * 55.6, 9);
  });

  it('is the error of the AI’s part of the peak, not of the whole: an existing load under it adds none', () => {
    // The AI peaks at 15% of the capacity and the existing load adds the rest: the error is 0.6 points, the band 1.2.
    expect(borderlineAt(75, { aiPct: 15 })).toBeNull();
    expect(borderlineAt(78.7, { aiPct: 15 })).toBeNull();
    expect(borderlineAt(79, { aiPct: 15 })).not.toBeNull();
    expect(borderlineAt(79, { aiPct: 15 })?.errorPts).toBeCloseTo(0.6, 9);
    // The same peak with the AI alone under it is well inside the band.
    expect(borderlineAt(78.7)).not.toBeNull();
  });

  it('follows the percentile the plan is sized on: a peak borderline at P99 is not at P95, whose daily peaks are steadier', () => {
    // At P99 the error is 1.77 times as wide, so the band reaches down to 70.1 instead of 74.1.
    expect(borderlineAt(71, { percentile: 0.95 })).toBeNull();
    expect(borderlineAt(71, { percentile: 0.99 })).not.toBeNull();
    expect(borderlineAt(71, { percentile: 0.99 })?.errorPts).toBeCloseTo(peakNoisePts(100, 71, 0.99), 9);
    expect(borderlineAt(70, { percentile: 0.99 })).toBeNull();
    // A lower percentile is steadier still.
    expect(borderlineAt(75, { percentile: 0.95 })).not.toBeNull();
    expect(borderlineAt(75, { percentile: 0.7 })).toBeNull();
    expect(borderlineAt(76, { percentile: 0.9 })).not.toBeNull();
  });
});

describe('what a borderline plan says', () => {
  it('names the size and its peak, the ceiling, the error and the safer size up with its own peak', () => {
    expect(borderlineAt(78)).toEqual({
      sku: 'F64',
      planningPeakPct: expect.closeTo(78, 6),
      ceilingPct: 80,
      errorPts: expect.closeTo(3.12, 9),
      withinPts: expect.closeTo(6.24, 9),
      saferSku: 'F128',
      saferPeakPct: expect.closeTo(39, 6),
    });
  });

  it('has no size up from the largest capacity', () => {
    expect(borderlineAt(79, { on: 'F2048', from: 'F64' })).toMatchObject({ sku: 'F2048', saferSku: null, saferPeakPct: null });
  });

  it('follows the recommendation, not the current size', () => {
    expect(borderlineAt(78, { on: 'F256', from: 'F64' })).toMatchObject({ sku: 'F256', saferSku: 'F512' });
  });

  it('is said in words: the peak, the ceiling, the error, and the safer size', () => {
    const text = describeBorderline(borderlineAt(78)!, 0.95);
    expect(text).toContain('The P95 peak on F64 is 78.0%');
    expect(text).toContain('within 6.2 points of your 80% ceiling');
    expect(text).toContain('twice the forecast’s own error, which is about 3.1 points (one standard deviation of its planning peak)');
    expect(text).not.toContain('from one forecast of the plan to another');
    expect(text).toContain('F128 is the safer choice (P95 peak 39.0%)');
    expect(borderlineAdvice(borderlineAt(78)!)).toBe('Borderline: F128 is the safer choice.');
  });

  it('says that there is no larger capacity to name for the largest', () => {
    const b = borderlineAt(79, { on: 'F2048', from: 'F64' })!;
    expect(describeBorderline(b, 0.95)).toContain('There is no larger capacity to name than F2048.');
    expect(borderlineAdvice(b)).toBe('Borderline: there is no larger capacity to name.');
  });
});

/** Whole plans, from days that are all the same: AI that peaks at `peakPct` of `on`, and nothing else on the capacity but `existingPct`. */
const flat = (peakPct: number, on: string, runs: number): Simulation => {
  const perTimepoint = (peakPct / 100) * getSku(on).cus * TIMEPOINT_SECONDS;
  return {
    scale: 1,
    runs,
    interactive: Array.from({ length: runs }, () => new Float64Array(TIMEPOINTS_PER_DAY)),
    backgroundPerTimepoint: new Float64Array(runs).fill(perTimepoint),
    interactiveTotal: new Float64Array(runs),
    backgroundTotal: new Float64Array(runs).fill(perTimepoint * TIMEPOINTS_PER_DAY),
    questions: new Float64Array(runs).fill(100),
  };
};

const scenarioWith = (options: { dedicated?: boolean; existingPct?: number; percentile?: number } = {}): Scenario => {
  const base = defaultScenario();
  return {
    ...base,
    baseline: { ...base.baseline, currentSku: 'F64', preset: options.dedicated ? 'none' : 'custom', hourlyPct: Array<number>(24).fill(options.existingPct ?? 0) },
    policy: { ...base.policy, aiMarginPct: 0, ...(options.percentile !== undefined ? { percentile: options.percentile } : {}) },
  };
};

const planAt = (peakPct: number, options: { on?: string; dedicated?: boolean; existingPct?: number; percentile?: number } = {}): { scenario: Scenario; plan: PlanResult } => {
  const scenario = scenarioWith(options);
  return { scenario, plan: buildPlan(scenario, [flat(peakPct, options.on ?? 'F64', 100)]) };
};

describe('a plan carries the marker', () => {
  it('on both sides of the edge, from the engine’s own metrics', () => {
    const inside = planAt(74.2).plan;
    expect(inside.recommended?.sku).toBe('F64');
    expect(inside.borderline).toMatchObject({ sku: 'F64', saferSku: 'F128' });
    const outside = planAt(73.9).plan;
    expect(outside.recommended?.sku).toBe('F64');
    expect(outside.borderline).toBeNull();
  });

  it('sized on P99, with the wider error of that percentile', () => {
    expect(planAt(71).plan.borderline).toBeNull();
    const wide = planAt(71, { percentile: 0.99 }).plan;
    expect(wide.recommended?.sku).toBe('F64');
    expect(wide.borderline).toMatchObject({ sku: 'F64', saferSku: 'F128', errorPts: expect.closeTo(peakNoisePts(100, 71, 0.99), 6) });
  });

  it('names the safer size and its own peak', () => {
    const { plan } = planAt(78);
    expect(plan.borderline?.saferPeakPct).toBeCloseTo(plan.metrics.find((m) => m.sku === 'F128')!.planningPeakPct, 9);
  });

  it('applies to a new dedicated capacity as well', () => {
    const { plan } = planAt(77, { dedicated: true });
    expect(plan.recommended?.sku).toBe('F64');
    expect(plan.borderline).toMatchObject({ sku: 'F64', saferSku: 'F128' });
  });

  it('has none when nothing fits', () => {
    const { plan } = planAt(81, { on: 'F2048' });
    expect(plan.recommended).toBeNull();
    expect(plan.borderline).toBeNull();
  });

  it('is judged by the AI’s part of the peak: an existing load takes the plan to the ceiling, and the forecast is as sure of it as of the AI', () => {
    // 15% of F64 from the AI and 60% from the existing load: a peak of 75%, 5 points under the ceiling, and an error of 0.6.
    const room = planAt(15, { existingPct: 60 }).plan;
    expect(room.metrics.find((m) => m.sku === 'F64')?.planningPeakPct).toBeCloseTo(75, 6);
    expect(room.recommended?.sku).toBe('F64');
    expect(room.borderline).toBeNull();
    // At 79% it is within two errors of the ceiling.
    const near = planAt(15, { existingPct: 64 }).plan;
    expect(near.recommended?.sku).toBe('F64');
    expect(near.borderline).toMatchObject({ sku: 'F64', saferSku: 'F128', errorPts: expect.closeTo(0.6, 6) });
  });
});

describe('the copied summary', () => {
  it('says that the plan is borderline and names the safer size', () => {
    const { scenario, plan } = planAt(78);
    const summary = buildSummary(scenario, plan);
    expect(summary).toMatch(/\*\*Borderline:\*\*/);
    expect(summary).toContain('F128 is the safer choice');
    expect(summary).toContain('F64');
  });

  it('says nothing of it for a plan with room, and states the error of the forecast either way', () => {
    const { scenario, plan } = planAt(50);
    const summary = buildSummary(scenario, plan);
    expect(summary).not.toMatch(/Borderline/);
    expect(summary).toContain('the planning peak of F64 is known to about ±2.0 points');
    expect(summary).toContain('4% of the AI’s own peak');
    expect(summary).toContain('two forecasts of the same plan differ by about 1.4 times that');
  });

  it('states the error of the AI’s part when something else is under it', () => {
    const { scenario, plan } = planAt(15, { existingPct: 60 });
    expect(buildSummary(scenario, plan)).toContain('known to about ±0.6 points');
  });

  it('states the error of the percentile the plan is sized on', () => {
    const { scenario, plan } = planAt(50, { percentile: 0.99 });
    const summary = buildSummary(scenario, plan);
    expect(summary).toContain('known to about ±3.5 points');
    expect(summary).toContain('at P99 the error is 1.8 times the one at P95');
  });

  it('states the error for an AI peak of half the capacity when no capacity fits', () => {
    const { scenario, plan } = planAt(81, { on: 'F2048' });
    const summary = buildSummary(scenario, plan);
    expect(summary).toContain('about ±2.0 points');
    expect(summary).toContain('for an AI peak of half the capacity');
  });

  it('says that there is no larger capacity to name for the largest', () => {
    const { scenario, plan } = planAt(79, { on: 'F2048' });
    expect(buildSummary(scenario, plan)).toMatch(/no larger capacity/);
  });
});
