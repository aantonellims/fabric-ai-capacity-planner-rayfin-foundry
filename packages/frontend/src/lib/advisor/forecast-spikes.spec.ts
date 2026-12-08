import { beforeAll, describe, expect, it } from 'vitest';

import type { PlanResult } from '@/lib/planner/plan';
import { defaultScenario } from '@/lib/planner/scenario';
import type { Scenario, SpikeReport } from '@/lib/planner/types';

import { ForecastSummarySchema, type EvidenceLevel } from './contracts';
import { computePlan, summarizePlan } from './forecast';

/**
 * The Advisor must be able to say which baseline the forecast was made with, and what the readings above 500% of the
 * capacity hold, in the summary it is given: as fields it can quote and as a sentence in the caveats.
 */
const evidence = (level: EvidenceLevel = 'L2') => ({ level, baselineNote: null, profileNote: null });
const spikes = (over: Partial<SpikeReport> = {}): SpikeReport => ({ mode: 'left-out', count: 19, sharePct: 70.24, material: true, addedPct: 14.3, ...over });

let scenario: Scenario;
let plan: PlanResult;

beforeAll(async () => {
  scenario = defaultScenario();
  scenario.policy = { ...scenario.policy, runs: 30 };
  plan = await computePlan(scenario);
});

const withSpikes = (note?: SpikeReport): Scenario => ({ ...scenario, baseline: { ...scenario.baseline, ...(note ? { spikes: note } : {}) } });

describe('summarizePlan: the baseline of the forecast', () => {
  it('has no baseline field when the existing load holds no spike, so a plain summary is the one it always was', () => {
    const summary = summarizePlan(withSpikes(), plan, evidence());
    expect(summary).not.toHaveProperty('baseline');
    expect(summary.caveats.join(' ')).not.toMatch(/pause or resume spike/);
  });

  it('says that the spikes were left out, how many there are and what they hold, rounded, in fields the contract accepts', () => {
    const summary = summarizePlan(withSpikes(spikes()), plan, evidence());
    expect(ForecastSummarySchema.safeParse(summary).success).toBe(true);
    expect(summary.baseline).toEqual({ spikes: 'left-out', spikeCount: 19, spikeSharePct: 70.2, material: true });
  });

  it('says that the baseline keeps them when it does', () => {
    const summary = summarizePlan(withSpikes(spikes({ mode: 'kept' })), plan, evidence());
    expect(ForecastSummarySchema.safeParse(summary).success).toBe(true);
    expect(summary.baseline).toEqual({ spikes: 'kept', spikeCount: 19, spikeSharePct: 70.2, material: true });
  });

  it('does not call a small share material', () => {
    const summary = summarizePlan(withSpikes(spikes({ count: 2, sharePct: 4.25, material: false })), plan, evidence());
    expect(summary.baseline).toEqual({ spikes: 'left-out', spikeCount: 2, spikeSharePct: 4.3, material: false });
  });

  it('puts the sentence in the caveats, in full: which baseline, what the spikes hold, and what the admin can do', () => {
    const left = summarizePlan(withSpikes(spikes()), plan, evidence()).caveats.find((c) => c.startsWith('The existing load leaves out'));
    expect(left).toContain('19 pause or resume spikes');
    expect(left).toContain('hold 70.2% of the consumption of the days the existing load was read from');
    expect(left).toContain('understated');
    expect(left).toContain('When the load is read in step 2, a baseline that keeps that consumption is offered');
    const kept = summarizePlan(withSpikes(spikes({ mode: 'kept' })), plan, evidence()).caveats.find((c) => c.startsWith('The existing load keeps'));
    expect(kept).toContain('spread over the 24 hours of the day each was read in');
  });

  it('says it in the headline when a material share is left out, so an answer that quotes the headline says it', () => {
    const headline = summarizePlan(withSpikes(spikes()), plan, evidence()).headline;
    expect(headline.endsWith('Existing load: spikes left out (19 hold 70.2% of the consumption).')).toBe(true);
  });

  it('leaves the headline alone when the share is small, or when the baseline keeps the consumption', () => {
    const plain = summarizePlan(withSpikes(), plan, evidence()).headline;
    expect(summarizePlan(withSpikes(spikes({ sharePct: 4, material: false })), plan, evidence()).headline).toBe(plain);
    expect(summarizePlan(withSpikes(spikes({ mode: 'kept' })), plan, evidence()).headline).toBe(plain);
  });
});
