import { describe, expect, it, vi } from 'vitest';

import { scaled } from '@/test/timing';

import { baselineBackgroundSeries, baselineSeries } from './baseline';
import { NOISE_REFERENCE_PERCENTILE, PEAK_NOISE_PCT_AT_100_DAYS, getSku, peakNoisePts, percentileNoiseFactor } from './constants';
import { evaluateSku } from './evaluate';
import { buildPlan, addedLoad } from './plan';
import { buildSimulationRequest, defaultScenario, parseScenario, serializeScenario } from './scenario';
import { simulate, simulateAll } from './simulate';
import type { ParametricProfile, Scenario } from './types';

/**
 * The same inputs must give the same answer, and the answer must not depend on anything that is not an input: not the
 * time, not chance, not the ids the planner makes up for a workload or a profile, not the names. The random days of the
 * forecast are drawn from the seed of the scenario's policy (2026 to start), saved with it, so there is nothing else for
 * them to depend on.
 */

/** What a pilot might give for a question: the planner has no cost of its own to start from, and a forecast needs one. */
const pilot = (): ParametricProfile => ({ kind: 'parametric', id: 'starter', name: 'Pilot', queriesPerQuestion: 3, daxCuMedian: 2, daxCuP95: 30, agentCuSeconds: 3_550 });

const quick = (change: Partial<Scenario> = {}): Scenario => {
  const base = defaultScenario();
  return { ...base, profiles: [pilot()], ...change, policy: { ...base.policy, runs: 40, ...change.policy } };
};

const planOf = (scenario: Scenario) => buildPlan(scenario, simulateAll(buildSimulationRequest(scenario)));

/** The planning peak of one size, without the rest of a plan. */
const peakOf = (scenario: Scenario, sku = 'F64'): number => {
  const [simulation] = simulateAll(buildSimulationRequest(scenario));
  return evaluateSku({
    simulation,
    baseline: baselineSeries(scenario.baseline),
    baselineBackground: baselineBackgroundSeries(scenario.baseline),
    skuName: sku,
    cus: getSku(sku).cus,
    policy: scenario.policy,
  }).planningPeakPct;
};

describe('the same scenario gives the same answer', () => {
  it('twice over: the same verdicts, the same peaks, the same charts, the same load added, the same marker', () => {
    const scenario = quick();
    const first = planOf(scenario);
    const second = planOf(scenario);
    expect(second.metrics).toEqual(first.metrics);
    expect(second.curve).toEqual(first.curve);
    expect(second.added).toEqual(first.added);
    expect(second.sensitivity).toEqual(first.sensitivity);
    expect(second.recommended?.sku).toBe(first.recommended?.sku);
    expect(second.headroomScale).toBe(first.headroomScale);
    expect(second.borderline).toEqual(first.borderline);
  });

  it('made again from scratch, with other ids, and after a save and a load', () => {
    const first = planOf(quick());
    const again = quick();
    expect(again.workloads[0].id).not.toBe(quick().workloads[0].id);
    expect(planOf(again).metrics).toEqual(first.metrics);
    expect(planOf(again).curve).toEqual(first.curve);

    const renamed: Scenario = {
      ...again,
      workloads: again.workloads.map((w) => ({ ...w, id: 'another', name: 'Another name', profileId: 'other' })),
      profiles: again.profiles.map((p) => ({ ...p, id: 'other', name: 'Other' })),
    };
    expect(planOf(renamed).metrics).toEqual(first.metrics);

    const loaded = parseScenario(serializeScenario(quick()));
    expect(loaded.ok && planOf(loaded.scenario).metrics).toEqual(first.metrics);
  });

  it('whatever the time, and without the forecast ever asking the platform for a random number or the time', () => {
    const scenario = quick();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('the forecast read the clock');
    });
    const random = vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('the forecast asked for a random number');
    });
    try {
      const first = planOf(scenario);
      const second = planOf(scenario);
      expect(second.metrics).toEqual(first.metrics);
    } finally {
      clock.mockRestore();
      random.mockRestore();
    }
  });

  it('on another day, as the same plan on the one before', () => {
    const scenario = quick();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const before = planOf(scenario);
      vi.setSystemTime(new Date('2031-06-30T12:34:56Z'));
      expect(planOf(scenario).metrics).toEqual(before.metrics);
    } finally {
      vi.useRealTimers();
    }
  });

  it('whichever way the days are asked for: one simulation or several, in any order', () => {
    const request = buildSimulationRequest(quick());
    const [a] = simulateAll({ ...request, scales: [1] });
    const [, b] = simulateAll({ ...request, scales: [0.5, 1] });
    expect(Array.from(b.interactiveTotal)).toEqual(Array.from(a.interactiveTotal));
    expect(Array.from(b.backgroundTotal)).toEqual(Array.from(a.backgroundTotal));
  });

  it('with more days, the days before are the same days: asking for more precision refines the answer, it does not draw it again', () => {
    const few = simulate(buildSimulationRequest(quick({ policy: { ...quick().policy, runs: 40 } })), 1);
    const many = simulate(buildSimulationRequest(quick({ policy: { ...quick().policy, runs: 100 } })), 1);
    expect(Array.from(many.interactiveTotal.slice(0, 40))).toEqual(Array.from(few.interactiveTotal));
  });

  it('keeps its seed in a saved file: the same file is the same forecast, and another seed is another set of days', () => {
    const file = JSON.parse(serializeScenario(quick()));
    expect(file.policy.seed).toBe(2026);
    const base = quick();
    const same = simulate(buildSimulationRequest({ ...base, policy: { ...base.policy, seed: 2026 } }), 1);
    const other = simulate(buildSimulationRequest({ ...base, policy: { ...base.policy, seed: 7 } }), 1);
    expect(Array.from(simulate(buildSimulationRequest(base), 1).interactiveTotal)).toEqual(Array.from(same.interactiveTotal));
    expect(Array.from(other.interactiveTotal)).not.toEqual(Array.from(same.interactiveTotal));
  });

  it('is not changed by what the simulation does not use: the existing load, the ceiling, the busy day planned for, the margin', () => {
    const base = quick();
    const other: Scenario = {
      ...base,
      baseline: { ...base.baseline, currentSku: 'F128', avgPct: 10, peakPct: 20, hourlyPct: Array<number>(24).fill(12), growthPct: 30 },
      policy: { ...base.policy, ceilingPct: 70, percentile: 0.99, aiMarginPct: 80 },
    };
    const a = simulate(buildSimulationRequest(base), 1);
    const b = simulate(buildSimulationRequest(other), 1);
    expect(Array.from(b.interactiveTotal)).toEqual(Array.from(a.interactiveTotal));
    expect(Array.from(b.backgroundTotal)).toEqual(Array.from(a.backgroundTotal));
  });
});

describe('a what-if moves the forecast by the setting, because it is drawn from the same random days', () => {
  it('more people never lower the planning peak of a size', () => {
    const peaks: number[] = [];
    for (let users = 100; users <= 2_000; users += 100) {
      const base = quick();
      const scenario: Scenario = { ...base, profiles: [{ ...pilot(), daxCuMedian: 4, daxCuP95: 40 }], workloads: [{ ...base.workloads[0], dailyActiveUsers: users }] };
      peaks.push(peakOf(scenario));
    }
    for (let i = 1; i < peaks.length; i += 1) expect(peaks[i]).toBeGreaterThanOrEqual(peaks[i - 1]);
    expect(peaks[peaks.length - 1]).toBeGreaterThan(peaks[0]);
  }, scaled(60_000));

  it('a heavier query never lowers it either', () => {
    const peaks = [1, 2, 3, 4, 6, 9, 14].map((median) => {
      const base = quick();
      return peakOf({ ...base, profiles: [{ ...pilot(), daxCuMedian: median, daxCuP95: median * 10 }] });
    });
    for (let i = 1; i < peaks.length; i += 1) expect(peaks[i]).toBeGreaterThanOrEqual(peaks[i - 1]);
  }, scaled(60_000));
});

/**
 * A capacity made for the AI alone, with DAX only, and an existing load that is the same every hour: the random days are
 * the AI's, which is what the noise is of. 500 users is in the middle of the sizes the stated error was measured on.
 */
const dedicated = (runs: number, salt: number): Scenario => {
  const base = defaultScenario();
  return {
    ...base,
    baseline: { ...base.baseline, currentSku: 'F32', preset: 'none', hourlyPct: Array<number>(24).fill(0) },
    profiles: [{ ...(base.profiles[0] as ParametricProfile), daxCuMedian: 3, daxCuP95: 30 }],
    workloads: [{ ...base.workloads[0], dailyActiveUsers: 500, questionsPerUserPerDay: 10, agentOnThisCapacity: false }],
    policy: { ...base.policy, runs, aiMarginPct: 0, seed: salt },
  };
};

/** The planning peak of a size with a flat existing load under the AI, and the AI's own planning peak as a share of that size. */
function measure(scenario: Scenario, sku: string, existingPct: number) {
  const [simulation] = simulateAll(buildSimulationRequest(scenario));
  const flatLoad = { ...scenario.baseline, hourlyPct: Array<number>(24).fill(existingPct) };
  const { cus } = getSku(sku);
  const metrics = evaluateSku({ simulation, baseline: baselineSeries(flatLoad), baselineBackground: baselineBackgroundSeries(flatLoad), skuName: sku, cus, policy: scenario.policy });
  return { peak: metrics.planningPeakPct, aiPct: (addedLoad(simulation, scenario.policy.percentile).peakCu / cus) * 100 };
}
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const deviation = (values: number[]) => Math.sqrt(values.reduce((sum, v) => sum + (v - mean(values)) ** 2, 0) / (values.length - 1));

describe('the error the forecast states', () => {
  it('is 4% of the AI’s own peak at 100 days: 2 points for an AI that peaks at half the capacity', () => {
    expect(PEAK_NOISE_PCT_AT_100_DAYS).toBe(4);
    expect(peakNoisePts(100)).toBeCloseTo(2, 9);
    expect(peakNoisePts(100, 80)).toBeCloseTo(3.2, 9);
    expect(peakNoisePts(100, 20)).toBeCloseTo(0.8, 9);
  });

  it('falls with the square root of the days simulated', () => {
    expect(peakNoisePts(400)).toBeCloseTo(1, 9);
    expect(peakNoisePts(25)).toBeCloseTo(4, 9);
    expect(peakNoisePts(25, 80)).toBeCloseTo(6.4, 9);
  });

  it('rounds to the three figures the Forecast precision control states: 3, 2 and 1 points', () => {
    expect(Math.round(peakNoisePts(40))).toBe(3);
    expect(Math.round(peakNoisePts(100))).toBe(2);
    expect(Math.round(peakNoisePts(300))).toBe(1);
  });

  it('never divides by nothing', () => {
    expect(Number.isFinite(peakNoisePts(0))).toBe(true);
    expect(peakNoisePts(0)).toBeGreaterThan(peakNoisePts(30));
  });

  it('is what the simulation does: the same plan, drawn from 24 other sets of days, varies by about the stated error', () => {
    for (const runs of [40, 100]) {
      const measured = Array.from({ length: 24 }, (_, salt) => measure(dedicated(runs, salt + 1), 'F32', 0));
      const peaks = measured.map((m) => m.peak);
      const stated = peakNoisePts(runs, mean(measured.map((m) => m.aiPct)));
      expect(mean(peaks)).toBeGreaterThan(20);
      expect(mean(peaks)).toBeLessThan(80);
      expect(deviation(peaks)).toBeGreaterThan(stated * 0.5);
      expect(deviation(peaks)).toBeLessThan(stated * 1.8);
    }
  }, scaled(120_000));

  it('is the error of the AI alone: the same days with a load under them move by exactly that load and are no noisier', () => {
    const runs = 40;
    const alone = Array.from({ length: 12 }, (_, salt) => measure(dedicated(runs, salt + 1), 'F32', 0).peak);
    const loaded = Array.from({ length: 12 }, (_, salt) => measure(dedicated(runs, salt + 1), 'F32', 40).peak);
    loaded.forEach((peak, salt) => expect(peak).toBeCloseTo(alone[salt] + 40, 6));
    expect(deviation(loaded)).toBeCloseTo(deviation(alone), 6);
  }, scaled(120_000));
});

describe('the error follows the percentile the plan is sized on', () => {
  it('is the stated one at the default P95, and wider the further out the percentile is: the standard error of a sample quantile', () => {
    expect(NOISE_REFERENCE_PERCENTILE).toBe(0.95);
    expect(percentileNoiseFactor(0.95)).toBeCloseTo(1, 9);
    // For a bell-shaped spread of the daily peaks the standard error of a quantile is sqrt(p (1 - p)) / density at the quantile.
    expect(percentileNoiseFactor(0.9)).toBeCloseTo(0.809, 2);
    expect(percentileNoiseFactor(0.99)).toBeCloseTo(1.766, 2);
    expect(percentileNoiseFactor(0.999)).toBeCloseTo(4.44, 1);
    expect(percentileNoiseFactor(0.5)).toBeCloseTo(0.593, 2);
    for (const [low, high] of [[0.5, 0.75], [0.75, 0.9], [0.9, 0.95], [0.95, 0.99], [0.99, 0.999]]) expect(percentileNoiseFactor(high)).toBeGreaterThan(percentileNoiseFactor(low));
  });

  it('is held to the percentiles the planner offers, and never fails on what is not one', () => {
    expect(percentileNoiseFactor(0.2)).toBe(percentileNoiseFactor(0.5));
    expect(percentileNoiseFactor(1)).toBe(percentileNoiseFactor(0.999));
    expect(Number.isFinite(percentileNoiseFactor(Number.NaN))).toBe(true);
    expect(percentileNoiseFactor(Number.NaN)).toBe(1);
  });

  it('scales the error in points: 2 points at P95 and 100 days for an AI that peaks at half the capacity, 3.5 at P99', () => {
    expect(peakNoisePts(100, 50, 0.95)).toBeCloseTo(2, 9);
    expect(peakNoisePts(100, 50, 0.99)).toBeCloseTo(3.53, 2);
    expect(peakNoisePts(100, 50)).toBe(peakNoisePts(100, 50, 0.95));
  });

  it('is what the simulation does at P99: the same plan, drawn from 24 other sets of days, varies by about the stated error', () => {
    const measured = Array.from({ length: 24 }, (_, salt) => {
      const scenario = dedicated(100, salt + 1);
      return measure({ ...scenario, policy: { ...scenario.policy, percentile: 0.99 } }, 'F32', 0);
    });
    const stated = peakNoisePts(100, mean(measured.map((m) => m.aiPct)), 0.99);
    const spread = deviation(measured.map((m) => m.peak));
    expect(spread).toBeGreaterThan(stated * 0.5);
    expect(spread).toBeLessThan(stated * 1.8);
  }, scaled(120_000));
});
