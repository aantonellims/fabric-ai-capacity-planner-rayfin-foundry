import { describe, expect, it, vi } from 'vitest';

import { scaled } from '@/test/timing';

import { SKUS } from './constants';
import { buildPlan, type PlanResult } from './plan';
import { buildSimulationRequest } from './scenario';
// The app starts with no cost per question, so these specs start from a plan that has one (see test/costed.ts).
import { costedScenario as defaultScenario } from '@/test/costed';
import { peakHourApplies, simulateAll } from './simulate';
import type { Baseline, ParametricProfile, Policy, Scenario, UsagePattern } from './types';

vi.setConfig({ testTimeout: scaled(90_000) });

/**
 * Every setting of "Fine-tune the assumptions", and the hours of step 3, has to move the forecast: a control that
 * changes nothing is a control that lies. Each test changes one setting of a plan and looks at what it moves.
 *
 * The plan counts DAX queries only, on purpose. A data agent's tokens are a flat load smoothed over 24 hours, so when
 * they are counted they carry most of the load and the shape of the burst moves the answer less (the last test shows it
 * still does). Without them the burst is the whole story, and each setting shows plainly.
 */
type Change = { usage?: Partial<UsagePattern>; policy?: Partial<Policy>; baseline?: Partial<Baseline> };

const plan = (change: Change = {}, agent = false): PlanResult => {
  const base = defaultScenario();
  const scenario: Scenario = {
    ...base,
    profiles: [{ ...(base.profiles[0] as ParametricProfile), daxCuMedian: 12, daxCuP95: 120 }],
    workloads: [{ ...base.workloads[0], dailyActiveUsers: 400, questionsPerUserPerDay: 10, agentOnThisCapacity: agent }],
    usage: { ...base.usage, ...change.usage },
    policy: { ...base.policy, runs: 40, aiMarginPct: 0, ...change.policy },
    baseline: { ...base.baseline, ...change.baseline },
  };
  return buildPlan(scenario, simulateAll(buildSimulationRequest(scenario)));
};

const peakOnCurrent = (p: PlanResult) => p.current.planningPeakPct;
const skuIndex = (p: PlanResult) => (p.recommended ? SKUS.findIndex((s) => s.name === p.recommended!.sku) : SKUS.length);

describe('every setting of Fine-tune moves the forecast', () => {
  const base = plan();

  it('the hours people ask in: the same questions in fewer hours make a much higher AI peak', () => {
    const narrow = plan({ usage: { startHour: 12, endHour: 14, peakHour: 12 } });
    expect(narrow.added.peakCu).toBeGreaterThan(base.added.peakCu * 1.5);
    // The questions of the day are the same: only when they come differs.
    expect(narrow.added.averageCu).toBeCloseTo(base.added.averageCu, 1);
    expect(skuIndex(narrow)).toBeGreaterThanOrEqual(skuIndex(base));
  });

  it('the share of sessions in the peak hour: a bigger share makes a much higher AI peak', () => {
    expect(plan({ usage: { peakSharePct: 60 } }).added.peakCu).toBeGreaterThan(base.added.peakCu * 1.5);
  });

  it('the peak hour: later, it meets less of the existing load’s busy morning, so the peak with the AI changes', () => {
    const later = plan({ usage: { peakHour: 16 } });
    expect(Math.abs(peakOnCurrent(later) - peakOnCurrent(base))).toBeGreaterThan(5);
  });

  it('the peak hour and its share do nothing when the peak hour is outside the hours of step 3, and the app says so', () => {
    const outside = { startHour: 8, endHour: 18, peakHour: 3 };
    expect(peakHourApplies({ ...defaultScenario().usage, ...outside })).toBe(false);
    expect(peakHourApplies(defaultScenario().usage)).toBe(true);
    const spread = plan({ usage: { ...outside, peakSharePct: 18 } });
    const same = plan({ usage: { ...outside, peakSharePct: 60 } });
    expect(same.added.peakCu).toBe(spread.added.peakCu);
  });

  it('questions per session: longer sessions bunch the questions and make a higher AI peak', () => {
    expect(plan({ usage: { questionsPerSession: 12 } }).added.peakCu).toBeGreaterThan(plan({ usage: { questionsPerSession: 1 } }).added.peakCu);
  });

  it('time between questions: a shorter pause bunches the questions of a session and makes a higher AI peak', () => {
    expect(plan({ usage: { thinkTimeSeconds: 5 } }).added.peakCu).toBeGreaterThan(plan({ usage: { thinkTimeSeconds: 300 } }).added.peakCu * 1.15);
  });

  it('day-to-day variation: a more variable volume makes a higher planning peak', () => {
    expect(plan({ usage: { dailyVolumeCvPct: 60 } }).added.peakCu).toBeGreaterThan(plan({ usage: { dailyVolumeCvPct: 0 } }).added.peakCu * 1.3);
  });

  it('the ceiling: a lower ceiling recommends a larger capacity', () => {
    expect(skuIndex(plan({ policy: { ceilingPct: 40 } }))).toBeGreaterThan(skuIndex(plan({ policy: { ceilingPct: 95 } })));
  });

  it('the busy day of the AI traffic: P99 plans for a higher peak than P90', () => {
    const p90 = plan({ policy: { percentile: 0.9 } });
    const p99 = plan({ policy: { percentile: 0.99 } });
    expect(p99.added.peakCu).toBeGreaterThan(p90.added.peakCu);
    expect(peakOnCurrent(p99)).toBeGreaterThan(peakOnCurrent(p90));
  });

  it('the forecast precision: the number of simulated days is the one asked for', () => {
    expect(plan({ policy: { runs: 40 } }).runs).toBe(40);
    expect(plan({ policy: { runs: 90 } }).runs).toBe(90);
  });

  it('the growth of the existing load: it raises the existing peak and the peak with the AI', () => {
    const grown = plan({ baseline: { growthPct: 30 } });
    expect(grown.current.baselinePeakPct).toBeCloseTo(base.current.baselinePeakPct * 1.3, 0);
    expect(peakOnCurrent(grown)).toBeGreaterThan(peakOnCurrent(base));
  });

  it('the margin on the AI’s CU-seconds: it raises the AI load by that share and the peak with it', () => {
    const padded = plan({ policy: { aiMarginPct: 50 } });
    expect(padded.added.averageCu).toBeCloseTo(base.added.averageCu * 1.5, 6);
    expect(peakOnCurrent(padded)).toBeGreaterThan(peakOnCurrent(base));
  });

  it('with the data agent counted its tokens are a flat load, so the burst settings move the forecast less, but still move it', () => {
    const narrowDax = plan({ usage: { startHour: 12, endHour: 14, peakHour: 12 } }).added.peakCu / base.added.peakCu;
    const counted = plan({}, true);
    const narrow = plan({ usage: { startHour: 12, endHour: 14, peakHour: 12 } }, true);
    const variable = plan({ usage: { dailyVolumeCvPct: 60 } }, true);
    expect(narrow.added.peakCu).toBeGreaterThan(counted.added.peakCu);
    expect(narrow.added.peakCu / counted.added.peakCu).toBeLessThan(1.5);
    expect(narrow.added.peakCu / counted.added.peakCu).toBeLessThan(narrowDax);
    expect(variable.added.peakCu).toBeGreaterThan(counted.added.peakCu * 1.3);
  });
});
