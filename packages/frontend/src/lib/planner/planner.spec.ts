import { describe, expect, it } from 'vitest';

import { baselineBackgroundSeries, baselineSeries, parseHourlyValues, presetHourly } from './baseline';
import {
  AI_MARGIN,
  SKUS,
  TIMEPOINT_SECONDS,
  TIMEPOINTS_PER_DAY,
  getSku,
} from './constants';
import { evaluateSku } from './evaluate';
import { buildPlan, maxAdoptionScale, withAiMargin } from './plan';
import { CUSTOM_NAME, UNMEASURED_NAME, applyValues, expectedQuestionCost, tokenCuSeconds } from './profiles';
import { Sampler, createUniform, quantile, sigmaFromMedianP95 } from './rng';
import {
  DEFAULT_QUERIES_PER_QUESTION,
  RETIRED_STARTER_NOTE,
  agentCostKnown,
  buildSimulationRequest,
  costIssues,
  daxCostKnown,
  defaultScenario as appDefaultScenario,
  parseScenario,
  scenarioIssues,
  serializeScenario,
  unmeasuredProfile,
  withMeasuredProfile,
} from './scenario';
import { effectiveRuns, sessionCumulative, simulate, simulateAll, smoothCircular } from './simulate';
import type { EmpiricalProfile, ParametricProfile, Simulation } from './types';
// The app starts with no cost per question, so the specs that need a forecast use a plan that has one (see test/costed.ts).
import { costedProfile, costedScenario as defaultScenario } from '@/test/costed';
import { isStarterScenario } from '@/lib/flow/readiness';

const policy = { ceilingPct: 80, percentile: 0.95 };

function sampler(seed = 1): Sampler {
  return new Sampler(createUniform(seed));
}

describe('random sampling', () => {
  it('is deterministic for a seed', () => {
    const a = createUniform(7);
    const b = createUniform(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  it('draws poisson counts with the requested mean for small and large rates', () => {
    for (const lambda of [3, 120]) {
      const s = sampler(3);
      const n = 20_000;
      let sum = 0;
      for (let i = 0; i < n; i += 1) sum += s.poisson(lambda);
      expect(sum / n).toBeGreaterThan(lambda * 0.97);
      expect(sum / n).toBeLessThan(lambda * 1.03);
    }
  });

  it('places the 95th percentile of the lognormal where the profile says', () => {
    const median = 2;
    const p95 = 30;
    const sigma = sigmaFromMedianP95(median, p95);
    const s = sampler(11);
    const draws = Array.from({ length: 40_000 }, () => s.lognormal(median, sigma));
    expect(quantile(draws, 0.5)).toBeGreaterThan(median * 0.95);
    expect(quantile(draws, 0.5)).toBeLessThan(median * 1.05);
    expect(quantile(draws, 0.95)).toBeGreaterThan(p95 * 0.9);
    expect(quantile(draws, 0.95)).toBeLessThan(p95 * 1.1);
  });
});

describe('token cost', () => {
  it('applies the published per-1K rates', () => {
    // 2,000 input + 500 output tokens = 400 CU seconds (Microsoft Learn Copilot example).
    expect(tokenCuSeconds(2000, 0, 500)).toBe(400);
    // Cached input is billed at 10 instead of 100 CU seconds per 1K.
    expect(tokenCuSeconds(1000, 1, 0)).toBe(10);
  });
});

describe('simulation', () => {
  const request = buildSimulationRequest({
    ...defaultScenario(),
    policy: { ...defaultScenario().policy, runs: 40 },
  });

  it('spreads every interactive CU second over the smoothing window without losing any', () => {
    const sim = simulate(request, 1);
    for (let run = 0; run < sim.runs; run += 1) {
      const smoothed = sim.interactive[run].reduce((s, v) => s + v, 0);
      expect(smoothed).toBeCloseTo(sim.interactiveTotal[run], 6);
    }
  });

  it('smooths a single spike evenly over ten timepoints', () => {
    const raw = new Float64Array(TIMEPOINTS_PER_DAY);
    raw[100] = 50;
    const out = smoothCircular(raw, 10);
    expect(out[99]).toBe(0);
    for (let t = 100; t < 110; t += 1) expect(out[t]).toBeCloseTo(5, 9);
    expect(out[110]).toBe(0);
  });

  it('wraps smoothing around midnight', () => {
    const raw = new Float64Array(TIMEPOINTS_PER_DAY);
    raw[TIMEPOINTS_PER_DAY - 1] = 10;
    const out = smoothCircular(raw, 10);
    expect(out[0]).toBeCloseTo(1, 9);
    expect(out[8]).toBeCloseTo(1, 9);
    expect(out[9]).toBe(0);
  });

  it('matches the expected question volume and token cost', () => {
    const sim = simulate(request, 1);
    const questions = sim.questions.reduce((s, v) => s + v, 0) / sim.runs;
    expect(questions).toBeGreaterThan(1600 * 0.95);
    expect(questions).toBeLessThan(1600 * 1.05);

    const expected = expectedQuestionCost(costedProfile(), {
      countDax: true,
      countTokens: true,
    });
    const background = sim.backgroundTotal.reduce((s, v) => s + v, 0) / sim.runs;
    expect(background / questions).toBeGreaterThan(expected.aiCu * 0.95);
    expect(background / questions).toBeLessThan(expected.aiCu * 1.05);

    const interactive = sim.interactiveTotal.reduce((s, v) => s + v, 0) / sim.runs;
    expect(interactive / questions).toBeGreaterThan(expected.daxCu * 0.85);
    expect(interactive / questions).toBeLessThan(expected.daxCu * 1.15);
  });

  it('scales load with adoption', () => {
    const [half, full] = simulateAll({ ...request, scales: [0.5, 1] });
    const mean = (s: Simulation) => s.questions.reduce((a, v) => a + v, 0) / s.runs;
    expect(mean(full) / mean(half)).toBeGreaterThan(1.9);
    expect(mean(full) / mean(half)).toBeLessThan(2.1);
  });

  it('is reproducible and varies with the seed', () => {
    const a = simulate(request, 1);
    const b = simulate(request, 1);
    const c = simulate({ ...request, seed: request.seed + 1 }, 1);
    expect(Array.from(a.interactiveTotal)).toEqual(Array.from(b.interactiveTotal));
    expect(Array.from(a.interactiveTotal)).not.toEqual(Array.from(c.interactiveTotal));
  });

  it('puts the configured share of sessions in the busiest hour', () => {
    const cumulative = sessionCumulative({
      ...request.usage,
      startHour: 8,
      endHour: 18,
      peakHour: 10,
      peakSharePct: 30,
    });
    expect(cumulative[TIMEPOINTS_PER_DAY]).toBeCloseTo(1, 9);
    const share = cumulative[11 * 120] - cumulative[10 * 120];
    expect(share).toBeCloseTo(0.3, 6);
    expect(cumulative[8 * 120]).toBe(0);
    expect(cumulative[TIMEPOINTS_PER_DAY] - cumulative[18 * 120]).toBe(0);
  });

  it('ignores token cost for skills that use an external LLM', () => {
    const skill = buildSimulationRequest({
      ...defaultScenario(),
      workloads: [{ ...defaultScenario().workloads[0], mode: 'external-skill' }],
    });
    const sim = simulate({ ...skill, runs: 30 }, 1);
    expect(sim.backgroundTotal.every((v) => v === 0)).toBe(true);
    expect(sim.interactiveTotal.some((v) => v > 0)).toBe(true);
  });

  it('reduces the run count for very large scenarios', () => {
    const withUsers = (users: number) => ({
      ...request,
      workloads: request.workloads.map((w) => ({ ...w, dailyActiveUsers: users })),
      runs: 100,
    });
    expect(effectiveRuns(withUsers(200), 1)).toBe(100);
    // 40,000 questions a day leaves a budget of 75 simulated days.
    expect(effectiveRuns(withUsers(5_000), 1)).toBe(75);
    // Never fewer than the minimum, however large the scenario.
    expect(effectiveRuns(withUsers(20_000), 1)).toBe(30);
    expect(effectiveRuns(withUsers(400_000), 1)).toBe(30);
  });
});

describe('capacity evaluation', () => {
  const sku = getSku('F64');
  const capacity = sku.cus * TIMEPOINT_SECONDS;

  function flatSimulation(): Simulation {
    return {
      scale: 1,
      runs: 1,
      interactive: [new Float64Array(TIMEPOINTS_PER_DAY)],
      backgroundPerTimepoint: new Float64Array(1),
      interactiveTotal: new Float64Array(1),
      backgroundTotal: new Float64Array(1),
      questions: new Float64Array(1),
    };
  }

  function baselineWithBurst(multiple: number, timepoints: number): Float64Array {
    const baseline = new Float64Array(TIMEPOINTS_PER_DAY).fill(capacity * 0.5);
    for (let t = 100; t < 100 + timepoints; t += 1) baseline[t] = capacity * multiple;
    return baseline;
  }

  const evaluate = (baseline: Float64Array, backgroundShare = 0) => {
    const baselineBackground = baseline.map((value) => value * backgroundShare);
    return evaluateSku({
      simulation: flatSimulation(),
      baseline,
      baselineBackground,
      skuName: sku.name,
      cus: sku.cus,
      policy,
    });
  };

  it('absorbs a short interactive overage inside the 10 minute protection window', () => {
    // 120% of interactive use for 30 minutes carries 0.2 x 30 min = 6 minutes of future capacity. Together with the tail
    // of the five minutes still to be smoothed (5.5 x 120% of a timepoint), that is 18.6 of the 20 timepoints of the next 10 minutes.
    const result = evaluate(baselineWithBurst(1.2, 60));
    expect(result.planningPeakPct).toBeCloseTo(120, 6);
    expect(result.pDelay).toBe(0);
    expect(result.maxDebtMinutesP95).toBeGreaterThan(5.9);
    expect(result.maxDebtMinutesP95).toBeLessThan(6.1);
    expect(result.verdict).toBe('tight');
  });

  it('starts delaying interactive work once the capacity of the next 10 minutes is used up', () => {
    // 150% of interactive use for 30 minutes: the carry-forward plus the smoothing tail (5.5 x 150% of a timepoint) fill the next 10
    // minutes after about 12 minutes (the 24th of 60 timepoints), and it takes about 12.5 more to burn down below that once the
    // burst is over: 37 + 25 timepoints, 31 minutes in all.
    const result = evaluate(baselineWithBurst(1.5, 60));
    expect(result.maxDebtMinutesP95).toBeGreaterThan(14.9);
    expect(result.pDelay).toBe(1);
    expect(result.pRejection).toBe(0);
    expect(result.minutesDelayed).toBeGreaterThan(30.5);
    expect(result.minutesDelayed).toBeLessThan(31.5);
    expect(result.verdict).toBe('insufficient');
  });

  it('delays sooner when the load is background, which smoothing has already scheduled for the next hour', () => {
    // The same 120% burst, but all background use: its CU seconds are spread over 24 hours, so the next 10 minutes are
    // already used up at the first timepoint over capacity, though the carry-forward is a fraction of a minute.
    const result = evaluate(baselineWithBurst(1.2, 60), 1);
    expect(result.pDelay).toBe(1);
    expect(result.maxDebtMinutesP95).toBeLessThan(6.1);
    expect(result.minutesDelayed).toBeGreaterThan(29);
    // A background load a little over capacity rejects interactive requests too: the next hour is used up as well.
    expect(result.pRejection).toBe(1);
  });

  it('does not throttle anything that stays within the capacity, whatever mix it is', () => {
    for (const share of [0, 0.5, 1]) {
      const result = evaluate(new Float64Array(TIMEPOINTS_PER_DAY).fill(capacity * 0.95), share);
      expect(result.pDelay).toBe(0);
      expect(result.pRejection).toBe(0);
    }
  });

  it('takes half of the existing load as background when nothing says, as for a load entered by hand', () => {
    const baseline = baselineWithBurst(1.2, 60);
    const unknown = evaluateSku({ simulation: flatSimulation(), baseline, skuName: sku.name, cus: sku.cus, policy });
    const half = evaluate(baseline, 0.5);
    expect(unknown.pDelay).toBe(half.pDelay);
    expect(unknown.minutesDelayed).toBeCloseTo(half.minutesDelayed ?? 0, 6);
  });

  it('pays the overage back once utilization drops below capacity', () => {
    const baseline = baselineWithBurst(1.5, 60);
    const result = evaluate(baseline);
    // Idle headroom of 50% for the rest of the day clears the 15 minute debt, so the
    // maximum is reached during the burst and not carried into the next day.
    expect(result.maxDebtMinutesP95).toBeLessThan(15.1);
  });

  it('reports headroom for a quiet capacity', () => {
    const result = evaluate(new Float64Array(TIMEPOINTS_PER_DAY).fill(capacity * 0.4));
    expect(result.verdict).toBe('ok');
    expect(result.avgUtilPct).toBeCloseTo(40, 6);
    expect(result.baselinePeakPct).toBeCloseTo(40, 6);
  });

  it('lowers utilization when the capacity grows', () => {
    const sim = simulate(
      buildSimulationRequest({ ...defaultScenario(), policy: { ...defaultScenario().policy, runs: 30 } }),
      1
    );
    const baseline = baselineSeries(defaultScenario().baseline);
    const peaks = SKUS.map(
      (s) =>
        evaluateSku({ simulation: sim, baseline, skuName: s.name, cus: s.cus, policy })
          .planningPeakPct
    );
    // The baseline is sized for F64, so a bigger SKU always has a lower peak.
    for (let i = 6; i < peaks.length; i += 1) expect(peaks[i]).toBeLessThan(peaks[i - 1]);
  });
});

describe('plan', () => {
  const scenario = {
    ...defaultScenario(),
    policy: { ...defaultScenario().policy, runs: 40, aiMarginPct: 0 },
  };
  const sims = simulateAll(buildSimulationRequest(scenario));
  const plan = buildPlan(scenario, sims);

  it('produces a complete result for the starter scenario', () => {
    expect(plan.metrics).toHaveLength(SKUS.length);
    expect(plan.curve.hours).toHaveLength(288);
    expect(plan.confidence).toBe('starter');
    expect(plan.focusSku).toBe('F64');
    expect(plan.recommended).not.toBeNull();
  });

  it('reports the average load the AI workload adds', () => {
    const expected = expectedQuestionCost(costedProfile(), { countDax: true, countTokens: true });
    const questions = 200 * 8;
    const averageCu = (questions * (expected.daxCu + expected.aiCu)) / 86_400;
    expect(plan.added.averageCu).toBeGreaterThan(averageCu * 0.93);
    expect(plan.added.averageCu).toBeLessThan(averageCu * 1.07);
    expect(plan.added.backgroundAverageCu).toBeGreaterThan(plan.added.interactiveAverageCu);
  });

  it('recommends the smallest capacity at or above the current one that meets the policy', () => {
    const recommended = plan.recommended!;
    expect(recommended.verdict).toBe('ok');
    const currentIndex = SKUS.findIndex((s) => s.name === 'F64');
    const recommendedIndex = SKUS.findIndex((s) => s.name === recommended.sku);
    expect(recommendedIndex).toBeGreaterThanOrEqual(currentIndex);
    for (let i = currentIndex; i < recommendedIndex; i += 1) {
      expect(plan.metrics[i].verdict).not.toBe('ok');
    }
  });

  it('searches from the smallest capacity for a dedicated AI capacity', () => {
    const dedicated = {
      ...scenario,
      baseline: { ...scenario.baseline, preset: 'none' as const, hourlyPct: Array<number>(24).fill(0) },
    };
    const result = buildPlan(dedicated, simulateAll(buildSimulationRequest(dedicated)));
    expect(result.recommended).not.toBeNull();
    expect(result.recommended!.cus).toBeLessThan(plan.recommended!.cus);
    expect(result.focusSku).toBe(result.recommended!.sku);
  });

  it('finds the adoption multiple where the policy stops being met', () => {
    const baseline = baselineSeries(scenario.baseline);
    const full = sims.find((s) => s.scale === 1)!;
    const scale = maxAdoptionScale(full, baseline, 'F256', policy);
    expect(scale).toBeGreaterThan(1);
    const fits = (s: number) =>
      evaluateSku({
        simulation: full,
        baseline,
        skuName: 'F256',
        cus: 256,
        policy,
        scaling: { ai: s },
      }).verdict;
    expect(fits(scale * 0.97)).toBe('ok');
    expect(fits(scale * 1.05)).not.toBe('ok');
  });

  it('returns zero headroom when the existing load already breaks the ceiling', () => {
    const baseline = new Float64Array(TIMEPOINTS_PER_DAY).fill(64 * TIMEPOINT_SECONDS * 0.95);
    expect(maxAdoptionScale(sims[0], baseline, 'F64', policy)).toBe(0);
  });

  it('ranks the inputs that move the peak the most', () => {
    expect(plan.sensitivity.length).toBeGreaterThanOrEqual(3);
    const spans = plan.sensitivity.map((r) => Math.abs(r.highDelta - r.lowDelta));
    expect([...spans].sort((a, b) => b - a)).toEqual(spans);
    for (const row of plan.sensitivity) expect(row.highDelta).toBeGreaterThanOrEqual(row.lowDelta);
  });

  it('simulates one day count per scenario, with no adoption phases', () => {
    expect(buildSimulationRequest(scenario).scales).toEqual([1]);
    expect(sims).toHaveLength(1);
  });

  it('flags calibrated profiles', () => {
    const calibrated = {
      ...scenario,
      profiles: [
        {
          kind: 'empirical' as const,
          id: 'starter',
          name: 'Pilot',
          samples: [{ queries: 3, daxCuSeconds: 10, aiCuSeconds: 500 }],
        },
      ],
    };
    const result = buildPlan(calibrated, simulateAll(buildSimulationRequest(calibrated)));
    expect(result.confidence).toBe('calibrated');
    expect(result.added.dailyQuestions).toBeGreaterThan(1500);
  });
});

describe('the margin on the AI’s CU-seconds', () => {
  const at = (aiMarginPct: number) => ({
    ...defaultScenario(),
    policy: { ...defaultScenario().policy, runs: 40, aiMarginPct },
  });
  // One simulation, planned with each margin: the margin is applied to the plan, not to the simulation.
  const sims = simulateAll(buildSimulationRequest(at(0)));
  const planAt = (aiMarginPct: number) => buildPlan(at(aiMarginPct), sims);

  it('starts at 25%, a judgement between no margin and a doubled cost', () => {
    expect(defaultScenario().policy.aiMarginPct).toBe(25);
    expect(AI_MARGIN).toMatchObject({ defaultPct: 25, minPct: 0, maxPct: 200 });
  });

  it('returns the very same simulation without a margin, and multiplies every AI series with one', () => {
    const base = sims[0];
    expect(withAiMargin(base, 0)).toBe(base);
    expect(withAiMargin(base, Number.NaN)).toBe(base);
    const padded = withAiMargin(base, 25);
    expect(padded).not.toBe(base);
    for (let run = 0; run < base.runs; run += 1) {
      expect(padded.interactiveTotal[run]).toBeCloseTo(base.interactiveTotal[run] * 1.25, 8);
      expect(padded.backgroundTotal[run]).toBeCloseTo(base.backgroundTotal[run] * 1.25, 8);
      expect(padded.backgroundPerTimepoint[run]).toBeCloseTo(base.backgroundPerTimepoint[run] * 1.25, 8);
      expect(padded.interactive[run][1200]).toBeCloseTo(base.interactive[run][1200] * 1.25, 8);
    }
    expect(padded.questions).toBe(base.questions);
    // The simulation that was given is left as it was.
    expect(base.interactiveTotal[0]).toBe(sims[0].interactiveTotal[0]);
  });

  it('plans exactly as it did before the margin existed when the margin is 0', () => {
    const none = planAt(0);
    expect(none.aiMarginPct).toBe(0);
    expect(none.added.averageCu).toBe(buildPlan(at(0), sims).added.averageCu);
    const average = sims[0].interactiveTotal.reduce((s, v) => s + v, 0) / sims[0].runs;
    expect(none.added.interactiveCuSecondsPerDay).toBeCloseTo(average, 6);
  });

  it('adds the margin to the AI load, the daily questions are not touched', () => {
    const none = planAt(0);
    const padded = planAt(25);
    expect(padded.aiMarginPct).toBe(25);
    expect(padded.added.averageCu).toBeCloseTo(none.added.averageCu * 1.25, 6);
    expect(padded.added.peakCu).toBeCloseTo(none.added.peakCu * 1.25, 1);
    expect(padded.added.interactiveCuSecondsPerDay).toBeCloseTo(none.added.interactiveCuSecondsPerDay * 1.25, 4);
    expect(padded.added.backgroundCuSecondsPerDay).toBeCloseTo(none.added.backgroundCuSecondsPerDay * 1.25, 4);
    expect(padded.added.dailyQuestions).toBe(none.added.dailyQuestions);
  });

  it('never lowers a peak, never recommends a smaller capacity, and raises the verdict’s caution as it grows', () => {
    const margins = [0, 10, 25, 50, 100, 200];
    const plans = margins.map(planAt);
    for (let i = 1; i < plans.length; i += 1) {
      for (let s = 0; s < plans[i].metrics.length; s += 1) {
        expect(plans[i].metrics[s].planningPeakPct).toBeGreaterThanOrEqual(plans[i - 1].metrics[s].planningPeakPct - 1e-9);
        expect(plans[i].metrics[s].pDelay).toBeGreaterThanOrEqual(plans[i - 1].metrics[s].pDelay - 1e-9);
      }
      const before = plans[i - 1].recommended ? SKUS.findIndex((s) => s.name === plans[i - 1].recommended!.sku) : SKUS.length;
      const after = plans[i].recommended ? SKUS.findIndex((s) => s.name === plans[i].recommended!.sku) : SKUS.length;
      expect(after).toBeGreaterThanOrEqual(before);
    }
  });

  it('counts the headroom on the padded load: the capacity absorbs that many times fewer people', () => {
    const none = planAt(0);
    const padded = planAt(25);
    expect(none.headroomScale).toBeLessThan(64);
    expect(padded.headroomScale * 1.25).toBeCloseTo(none.headroomScale, 3);
  });

  it('is the room an estimate that is too low has: a plan sized with the margin survives a cost that is that much higher', () => {
    const padded = planAt(25);
    const baseline = baselineSeries(at(25).baseline);
    const background = baselineBackgroundSeries(at(25).baseline);
    const recommended = padded.recommended!;
    // The capacity chosen for the padded load still meets the policy when the true cost is the padded one.
    const truth = evaluateSku({ simulation: withAiMargin(sims[0], 25), baseline, baselineBackground: background, skuName: recommended.sku, cus: recommended.cus, policy });
    expect(truth.verdict).toBe('ok');
    // And the same capacity has at least the margin of room over the estimate, whatever the steps between sizes.
    expect(padded.recommendedHeadroom! * 1.25).toBeGreaterThanOrEqual(1.25 * 0.999);
  });

  it('is kept in a saved plan, rounded and held to 0 to 200, and is none in a plan saved before it existed', () => {
    const fileWith = (aiMarginPct: unknown) => {
      const file = JSON.parse(serializeScenario(defaultScenario()));
      file.policy.aiMarginPct = aiMarginPct;
      const parsed = parseScenario(JSON.stringify(file));
      expect(parsed.ok).toBe(true);
      return parsed.ok ? parsed.scenario.policy.aiMarginPct : Number.NaN;
    };
    expect(fileWith(40)).toBe(40);
    expect(fileWith(12.6)).toBe(13);
    expect(fileWith(0)).toBe(0);
    expect(fileWith(9e9)).toBe(200);
    expect(fileWith(-5)).toBe(0);
    expect(fileWith('lots')).toBe(0);

    const older = JSON.parse(serializeScenario(defaultScenario()));
    delete older.policy.aiMarginPct;
    const parsed = parseScenario(JSON.stringify(older));
    expect(parsed.ok && parsed.scenario.policy.aiMarginPct).toBe(0);
  });
});

describe('baseline', () => {
  it('builds a curve with the requested average and peak', () => {
    const hourly = presetHourly('business', 35, 60);
    const mean = hourly.reduce((s, v) => s + v, 0) / 24;
    expect(mean).toBeGreaterThan(34.5);
    expect(mean).toBeLessThan(35.5);
    expect(Math.max(...hourly)).toBeGreaterThan(59);
    expect(Math.max(...hourly)).toBeLessThanOrEqual(60);
    expect(hourly[11]).toBeGreaterThan(hourly[2]);
  });

  it('builds night, flat and empty profiles', () => {
    const night = presetHourly('night', 30, 70);
    expect(night[2]).toBeGreaterThan(night[14]);
    expect(new Set(presetHourly('flat', 40, 80)).size).toBe(1);
    expect(presetHourly('none', 40, 80).every((v) => v === 0)).toBe(true);
  });

  it('converts the hourly profile to absolute CU seconds', () => {
    const baseline = { ...defaultScenario().baseline, hourlyPct: Array<number>(24).fill(50) };
    const series = baselineSeries(baseline);
    expect(series[0]).toBeCloseTo(0.5 * 64 * TIMEPOINT_SECONDS, 6);
    expect(series[1500]).toBeCloseTo(0.5 * 64 * TIMEPOINT_SECONDS, 6);
    const grown = baselineSeries({ ...baseline, growthPct: 20 });
    expect(grown[0]).toBeCloseTo(0.6 * 64 * TIMEPOINT_SECONDS, 6);
  });

  it('parses pasted hourly values', () => {
    const plain = Array.from({ length: 24 }, (_, i) => i).join(', ');
    expect(parseHourlyValues(plain)).toEqual({ ok: true, values: Array.from({ length: 24 }, (_, i) => i) });

    const pairs = Array.from({ length: 24 }, (_, h) => `${h}\t${h + 1}%`).join('\n');
    const parsed = parseHourlyValues(pairs);
    expect(parsed.ok && parsed.values[5]).toBe(6);

    expect(parseHourlyValues('1 2 3').ok).toBe(false);
    expect(parseHourlyValues('a, b').ok).toBe(false);
    expect(parseHourlyValues(Array(24).fill('2000').join(' ')).ok).toBe(false);
  });
});

describe('scenario files', () => {
  it('round-trips through JSON', () => {
    const scenario = defaultScenario();
    const parsed = parseScenario(serializeScenario(scenario));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.scenario).toEqual(scenario);
  });

  it('rejects files that are not planner scenarios', () => {
    expect(parseScenario('not json').ok).toBe(false);
    expect(parseScenario('{"version":2}').ok).toBe(false);
    expect(parseScenario('[]').ok).toBe(false);
  });

  it('clamps unsafe values and repairs dangling references', () => {
    const scenario = defaultScenario();
    const tampered = JSON.parse(serializeScenario(scenario));
    tampered.workloads[0].dailyActiveUsers = 9e12;
    tampered.workloads[0].profileId = 'missing';
    tampered.policy.runs = 1e9;
    tampered.baseline.currentSku = 'F3';
    const parsed = parseScenario(JSON.stringify(tampered));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.scenario.workloads[0].dailyActiveUsers).toBe(1_000_000);
    expect(parsed.scenario.workloads[0].profileId).toBe(parsed.scenario.profiles[0].id);
    expect(parsed.scenario.policy.runs).toBe(400);
    expect(parsed.scenario.baseline.currentSku).toBe('F64');
  });

  it('blocks scenarios that are too large to simulate', () => {
    const scenario = defaultScenario();
    scenario.workloads[0].dailyActiveUsers = 500_000;
    scenario.workloads[0].questionsPerUserPerDay = 20;
    expect(scenarioIssues(scenario)[0]).toContain('questions a day');
    expect(scenarioIssues(defaultScenario())).toEqual([]);
  });

  it('turns token counts from older files into the agent cost', () => {
    const file = JSON.parse(serializeScenario(defaultScenario()));
    file.profiles = [
      {
        kind: 'parametric',
        id: 'starter',
        name: 'Starter assumptions',
        queriesPerQuestion: 3,
        daxCuMedian: 2,
        daxCuP95: 30,
        inputTokens: 8000,
        cachedInputSharePct: 50,
        outputTokens: 800,
      },
    ];
    const parsed = parseScenario(JSON.stringify(file));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [profile] = parsed.scenario.profiles;
    // The number an older file's tokens come to is kept as it was, whatever the starter is now.
    expect(profile.kind === 'parametric' && profile.agentCuSeconds).toBe(760);
    expect(profile).not.toHaveProperty('inputTokens');
  });

  it('keeps the extra cost of row-level security a plan was saved with, within the limits, and nothing when it says none', () => {
    const profileWith = (rlsExtraPct: unknown) => {
      const file = JSON.parse(serializeScenario(defaultScenario()));
      file.profiles[0] = { ...file.profiles[0], rlsExtraPct };
      const parsed = parseScenario(JSON.stringify(file));
      expect(parsed.ok).toBe(true);
      return parsed.ok ? (parsed.scenario.profiles[0] as ParametricProfile) : undefined;
    };
    expect(profileWith(30)?.rlsExtraPct).toBe(30);
    // Zero says that roles apply and add nothing the planner counts: it stays, as the box stays ticked.
    expect(profileWith(0)?.rlsExtraPct).toBe(0);
    expect(profileWith(9e9)?.rlsExtraPct).toBe(500);
    expect(profileWith(-5)?.rlsExtraPct).toBe(0);
    expect(profileWith('lots')).not.toHaveProperty('rlsExtraPct');
    expect(profileWith(null)).not.toHaveProperty('rlsExtraPct');
    expect(defaultScenario().profiles[0]).not.toHaveProperty('rlsExtraPct');
  });
});

describe('the cost per question the app starts with', () => {
  const costOf = (over: Partial<ParametricProfile>) => expectedQuestionCost(costedProfile(over), { countDax: true, countTokens: true });

  it('is none: nobody measured one, so the planner has no figure of its own for a query or for the data agent', () => {
    const scenario = appDefaultScenario();
    expect(scenario.profiles).toEqual([
      { kind: 'parametric', id: 'starter', name: UNMEASURED_NAME, queriesPerQuestion: 3, daxCuMedian: 0, daxCuP95: 0, agentCuSeconds: 0 },
    ]);
    expect(daxCostKnown(scenario.profiles[0])).toBe(false);
    expect(agentCostKnown(scenario.profiles[0])).toBe(false);
    expect(costIssues(scenario)).toEqual(['The cost of a query on "Data agent on a semantic model" is not measured yet.']);
  });

  it('counts the figures someone gives, whatever they are, and nothing else', () => {
    const typed = costedProfile({ daxCuMedian: 0.4, daxCuP95: 3, agentCuSeconds: 0 });
    expect(daxCostKnown(typed)).toBe(true);
    expect(agentCostKnown(typed)).toBe(false);
    expect(agentCostKnown(costedProfile({ agentCuSeconds: 12 }))).toBe(true);
    expect(daxCostKnown(undefined)).toBe(false);
    expect(agentCostKnown(undefined)).toBe(false);
  });

  it('cost more as the questions get heavier', () => {
    const light = costOf({ daxCuMedian: 1, daxCuP95: 10, agentCuSeconds: 1_500 });
    const typical = costOf({});
    const heavy = costOf({ daxCuMedian: 5, daxCuP95: 100, agentCuSeconds: 8_050 });
    expect(light.daxCu).toBeLessThan(typical.daxCu);
    expect(typical.daxCu).toBeLessThan(heavy.daxCu);
    expect(light.aiCu).toBeLessThan(typical.aiCu);
    expect(typical.aiCu).toBeLessThan(heavy.aiCu);
  });

  it('names an unmeasured profile once someone sets a number on it, but never a name the user typed', () => {
    const empty = unmeasuredProfile();
    expect(applyValues(empty, { daxCuMedian: 3 }).name).toBe(CUSTOM_NAME);
    expect(applyValues(empty, { agentCuSeconds: 500 }).name).toBe('Custom questions');
    expect(applyValues({ ...empty, name: 'Sales agent' }, { daxCuMedian: 3 }).name).toBe('Sales agent');
  });

  it('keeps the costly query at or above the median', () => {
    const edited = applyValues(unmeasuredProfile(), { daxCuMedian: 50 });
    expect(edited.daxCuP95).toBe(50);
    expect(applyValues(edited, { daxCuP95: 10 }).daxCuP95).toBe(50);
  });

  it('is replaced when pilot measurements serve every workload', () => {
    const pilot: EmpiricalProfile = {
      kind: 'empirical',
      id: 'pilot',
      name: 'Pilot',
      samples: [{ queries: 3, daxCuSeconds: 4, aiCuSeconds: 500 }],
    };
    const scenario = defaultScenario();

    const replaced = withMeasuredProfile(scenario, pilot, true);
    expect(replaced.profiles.map((p) => p.id)).toEqual(['pilot']);
    expect(replaced.workloads.every((w) => w.profileId === 'pilot')).toBe(true);
    expect(scenarioIssues(replaced)).toEqual([]);

    const added = withMeasuredProfile(scenario, pilot, false);
    expect(added.profiles.map((p) => p.id)).toEqual(['starter', 'pilot']);
    expect(added.workloads).toEqual(scenario.workloads);
  });

  it('raises the forecast when the questions get heavier', () => {
    const forecast = (over: Partial<ParametricProfile>) => {
      const scenario = {
        ...defaultScenario(),
        profiles: [costedProfile(over)],
        policy: { ...defaultScenario().policy, runs: 40 },
      };
      return buildPlan(scenario, simulateAll(buildSimulationRequest(scenario)));
    };
    const light = forecast({ daxCuMedian: 1, daxCuP95: 10, agentCuSeconds: 1_500 }).added.averageCu;
    const typical = forecast({}).added.averageCu;
    const heavy = forecast({ daxCuMedian: 5, daxCuP95: 100, agentCuSeconds: 8_050 }).added.averageCu;
    expect(light).toBeLessThan(typical);
    expect(typical).toBeLessThan(heavy);
  });
});

describe('a scenario file that still carries one of the starter costs the planner used to offer', () => {
  const RETIRED = {
    light: { name: 'Light questions', queriesPerQuestion: 2, daxCuMedian: 1, daxCuP95: 10, agentCuSeconds: 1_500 },
    typical: { name: 'Typical questions', queriesPerQuestion: 3, daxCuMedian: 2, daxCuP95: 30, agentCuSeconds: 3_550 },
    heavy: { name: 'Heavy questions', queriesPerQuestion: 5, daxCuMedian: 5, daxCuP95: 100, agentCuSeconds: 8_050 },
  } as const;

  /** A file as the planner saved it, with the first profile replaced. */
  const fileWith = (profile: Record<string, unknown>) => {
    const file = JSON.parse(serializeScenario(appDefaultScenario()));
    file.profiles = [{ kind: 'parametric', id: 'starter', ...profile }];
    return JSON.stringify(file);
  };

  it.each(Object.entries(RETIRED))('loads safely with the %s cost ignored, so the cost is not set, and says so', (_id, retired) => {
    const parsed = parseScenario(fileWith(retired));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    // The queries per question of a starter went with it: it is back to where a plan starts.
    expect(parsed.scenario.profiles).toEqual([
      { kind: 'parametric', id: 'starter', name: UNMEASURED_NAME, queriesPerQuestion: DEFAULT_QUERIES_PER_QUESTION, daxCuMedian: 0, daxCuP95: 0, agentCuSeconds: 0 },
    ]);
    expect(parsed.notes).toEqual([RETIRED_STARTER_NOTE]);
    expect(costIssues(parsed.scenario)).toHaveLength(1);
    // A file nobody changed otherwise is the plan the planner starts from, so it shows what an unchosen model shows, not a forecast.
    expect(isStarterScenario(parsed.scenario)).toBe(true);
  });

  it('reads the older form of the same files, which gave the tokens of the data agent and not their sum', () => {
    const { name, queriesPerQuestion, daxCuMedian, daxCuP95 } = RETIRED.typical;
    const rest = { name, queriesPerQuestion, daxCuMedian, daxCuP95 };
    // 50,000 input tokens, half of them cached, and 2,000 output come to 2,500 + 250 + 800 = 3,550 CU-seconds.
    const parsed = parseScenario(fileWith({ ...rest, inputTokens: 50_000, cachedInputSharePct: 50, outputTokens: 2_000 }));
    expect(parsed.ok && parsed.scenario.profiles[0]).toMatchObject({ name: UNMEASURED_NAME, agentCuSeconds: 0 });
    expect(parsed.ok && parsed.notes).toEqual([RETIRED_STARTER_NOTE]);
    // Other tokens are the admin's own: kept, with their sum.
    const own = parseScenario(fileWith({ ...rest, inputTokens: 20_000, cachedInputSharePct: 50, outputTokens: 2_000 }));
    expect(own.ok && own.scenario.profiles[0]).toMatchObject({ name: 'Typical questions', agentCuSeconds: 1_900 });
    expect(own.ok && own.notes).toEqual([]);
  });

  it('says it once, however many profiles carry one', () => {
    const file = JSON.parse(fileWith(RETIRED.typical));
    file.profiles.push({ kind: 'parametric', id: 'second', ...RETIRED.heavy });
    const parsed = parseScenario(JSON.stringify(file));
    expect(parsed.ok && parsed.notes).toEqual([RETIRED_STARTER_NOTE]);
  });

  it('reads a preset id on a profile the same way, whatever numbers come with it', () => {
    for (const preset of ['light', 'typical', 'heavy', 'Typical', 'heavy ']) {
      const parsed = parseScenario(fileWith({ name: 'Sales questions', queriesPerQuestion: 4, daxCuMedian: 7, daxCuP95: 70, agentCuSeconds: 900, preset }));
      expect(parsed.ok && parsed.scenario.profiles[0], preset).toMatchObject({ name: UNMEASURED_NAME, queriesPerQuestion: DEFAULT_QUERIES_PER_QUESTION, daxCuMedian: 0, agentCuSeconds: 0 });
      expect(parsed.ok && parsed.notes, preset).toEqual([RETIRED_STARTER_NOTE]);
    }
    const byId = parseScenario(fileWith({ name: 'Custom questions', queriesPerQuestion: 3, daxCuMedian: 2, daxCuP95: 30, agentCuSeconds: 3_550, presetId: 'typical' }));
    expect(byId.ok && byId.notes).toEqual([RETIRED_STARTER_NOTE]);
  });

  it('keeps a cost the admin typed, even when it is called Typical questions or has the same numbers as one', () => {
    const edited = parseScenario(fileWith({ ...RETIRED.typical, agentCuSeconds: 2_100 }));
    expect(edited.ok && edited.scenario.profiles[0]).toMatchObject({ name: 'Typical questions', daxCuMedian: 2, agentCuSeconds: 2_100 });
    expect(edited.ok && edited.notes).toEqual([]);
    const renamed = parseScenario(fileWith({ ...RETIRED.typical, name: 'Sales agent' }));
    expect(renamed.ok && renamed.scenario.profiles[0]).toMatchObject({ name: 'Sales agent', daxCuMedian: 2, agentCuSeconds: 3_550 });
    expect(renamed.ok && renamed.notes).toEqual([]);
  });

  it('says nothing about a file saved by this planner', () => {
    const parsed = parseScenario(serializeScenario(appDefaultScenario()));
    expect(parsed.ok && parsed.notes).toEqual([]);
    const costed = parseScenario(serializeScenario(defaultScenario()));
    expect(costed.ok && costed.notes).toEqual([]);
  });
});
