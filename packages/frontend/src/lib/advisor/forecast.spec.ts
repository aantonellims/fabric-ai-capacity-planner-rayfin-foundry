import { beforeAll, describe, expect, it } from 'vitest';

import { confidenceOf } from '@/lib/flow/confidence';
import type { PlanResult } from '@/lib/planner/plan';
import { costedScenario as defaultScenario } from '@/test/costed';
import type { Scenario } from '@/lib/planner/types';

import { EVIDENCE_RANK, computePlan, evidenceSentence, isAbortError, summarizePlan } from './forecast';
import { ForecastSummarySchema, type EvidenceLevel } from './contracts';

const evidence = (level: EvidenceLevel = 'L0') => ({ level, baselineNote: null, profileNote: null });

let scenario: Scenario;
let plan: PlanResult;

beforeAll(async () => {
  scenario = defaultScenario();
  scenario.policy = { ...scenario.policy, runs: 30 };
  plan = await computePlan(scenario);
});

describe('summarizePlan', () => {
  it('maps a plan to a summary the contract accepts', () => {
    const summary = summarizePlan(scenario, plan, evidence());
    expect(ForecastSummarySchema.safeParse(summary).success).toBe(true);

    expect(summary.verdict).toBe(plan.current.verdict);
    expect(summary.currentSku).toBe('F64');
    expect(summary.recommendedSku).toBe(plan.recommended?.sku ?? null);
    expect(summary.ceilingPct).toBe(80);
    expect(summary.dailyQuestions).toBe(1600);
    expect(summary.planningPeakPctOnCurrent).toBeCloseTo(plan.current.planningPeakPct, 1);
    expect(summary.pDelayOnCurrentPct).toBeCloseTo(plan.current.pDelay * 100, 1);
    expect(summary.addedAverageCu).toBeCloseTo(plan.added.averageCu, 1);
    expect(summary.addedPeakCu).toBeCloseTo(plan.added.peakCu, 0);
    expect(summary.evidenceLevel).toBe('L0');
  });

  it('shares the work between the data agent and DAX', () => {
    const summary = summarizePlan(scenario, plan, evidence());
    const { backgroundCuSecondsPerDay: agent, interactiveCuSecondsPerDay: dax } = plan.added;
    expect(summary.agentSharePct).toBeCloseTo((agent / (agent + dax)) * 100, 1);
    expect(summary.agentSharePct).toBeGreaterThan(0);
    expect(summary.agentSharePct).toBeLessThanOrEqual(100);
  });

  it('keeps the four biggest drivers in the engine order', () => {
    const summary = summarizePlan(scenario, plan, evidence());
    expect(summary.drivers.length).toBeLessThanOrEqual(4);
    expect(summary.drivers.map((d) => d.label)).toEqual(plan.sensitivity.slice(0, 4).map((r) => r.label));
  });

  it('carries the confidence score, its evidence, the margin and the steps that raise it, when the app rated the evidence', () => {
    const rated = confidenceOf({ load: { kind: 'read', source: 'fuam', stale: false, sparse: false, windowDays: 14 }, agent: { kind: 'excluded' }, dax: { kind: 'history', queries: 200, thin: false, burst: false } });
    const summary = summarizePlan(scenario, plan, { ...evidence('L2'), confidence: rated });
    expect(ForecastSummarySchema.safeParse(summary).success).toBe(true);
    expect(summary.confidence).toMatchObject({ level: 'medium', evidence: rated.evidence });
    expect(summary.confidence?.score).toBeLessThanOrEqual(74);
    // The margin the plan includes counts: the room is measured on the estimate, not on the padded load.
    expect(summary.confidence?.marginScale).toBe(plan.recommendedHeadroom === null ? null : Math.round(plan.recommendedHeadroom * (1 + plan.aiMarginPct / 100) * 100) / 100);
    expect(summary.confidence?.raise[0]).toMatch(/\(about \+\d+ points\)$/);
  });

  it('says what margin the figures include, in the summary and in the caveats', () => {
    const summary = summarizePlan(scenario, plan, evidence());
    expect(summary.aiMarginPct).toBe(25);
    expect(summary.caveats.join(' ')).toMatch(/Every AI figure includes a 25% margin on its CU-seconds/);
    const bare: Scenario = { ...scenario, policy: { ...scenario.policy, aiMarginPct: 0 } };
    const barePlan = { ...plan, aiMarginPct: 0 };
    const none = summarizePlan(bare, barePlan, evidence());
    expect(none.aiMarginPct).toBe(0);
    expect(none.caveats.join(' ')).toMatch(/No margin was added to the AI’s CU-seconds/);
    expect(ForecastSummarySchema.safeParse(none).success).toBe(true);
  });

  it('has no confidence when the evidence was not rated', () => {
    expect(summarizePlan(scenario, plan, evidence()).confidence).toBeUndefined();
    expect(summarizePlan(scenario, plan, { ...evidence(), confidence: null }).confidence).toBeUndefined();
  });

  it('lists the current capacity, its neighbours and the recommended one in size order', () => {
    const summary = summarizePlan(scenario, plan, evidence());
    const names = summary.skus.map((s) => s.sku);
    expect(names).toEqual(expect.arrayContaining(['F16', 'F32', 'F64', 'F128', 'F256']));
    if (plan.recommended) expect(names).toContain(plan.recommended.sku);
    const sizes = names.map((name) => plan.metrics.findIndex((m) => m.sku === name));
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
    expect(names.length).toBeLessThanOrEqual(12);
  });

  it('adds a far recommendation to the neighbours', () => {
    const far: PlanResult = { ...plan, recommended: plan.metrics.find((m) => m.sku === 'F1024') ?? null };
    const names = summarizePlan(scenario, far, evidence()).skus.map((s) => s.sku);
    expect(names).toContain('F1024');
    expect(names).toContain('F64');
  });

  it('says there is no single capacity when nothing fits', () => {
    const none: PlanResult = { ...plan, recommended: null, current: { ...plan.current, verdict: 'insufficient' } };
    const summary = summarizePlan(scenario, none, evidence());
    expect(summary.verdict).toBe('beyond');
    expect(summary.recommendedSku).toBeNull();
    expect(summary.headline).toMatch(/No single capacity up to F2048/);

    const tight: PlanResult = { ...plan, recommended: null, current: { ...plan.current, verdict: 'tight' } };
    expect(summarizePlan(scenario, tight, evidence()).verdict).toBe('beyond');
  });

  it('words the headline for staying, moving and a new capacity', async () => {
    const stay = summarizePlan(scenario, { ...plan, recommended: plan.current }, evidence());
    expect(stay.headline).toBe('F64 keeps the planned AI workload within the 80% ceiling.');

    const move = summarizePlan(scenario, { ...plan, recommended: plan.metrics.find((m) => m.sku === 'F128') ?? null }, evidence());
    expect(move.headline).toBe('Move from F64 to F128 to keep the planned AI workload within the 80% ceiling.');

    const dedicated: Scenario = { ...scenario, baseline: { ...scenario.baseline, preset: 'none', hourlyPct: Array<number>(24).fill(0) } };
    const dedicatedPlan = await computePlan(dedicated);
    const start = summarizePlan(dedicated, dedicatedPlan, evidence());
    expect(start.headline).toMatch(/^Start with F\d+: the smallest capacity/);
    expect(start.recommendedSku).toBe(dedicatedPlan.recommended?.sku);
  });

  it('always states what the estimate rests on', () => {
    const levels: EvidenceLevel[] = ['L0', 'L1', 'L2', 'L3'];
    for (const level of levels) {
      const summary = summarizePlan(scenario, plan, evidence(level));
      expect(summary.caveats[0]).toBe(evidenceSentence(level));
      expect(summary.caveats.join(' ')).toMatch(/Forecast confidence/);
      expect(ForecastSummarySchema.safeParse(summary).success).toBe(true);
    }
    expect(evidenceSentence('L0')).toMatch(/nothing about the model was measured; the cost per question is a number the admin typed/);
    expect(evidenceSentence('L1')).toMatch(/structure was read, but what a query costs was not measured/);
    expect(evidenceSentence('L2')).toMatch(/measured on the model \(its history on the capacity, or approved test queries\)/);
    expect(evidenceSentence('L3')).toMatch(/measured in a pilot/);
    expect(EVIDENCE_RANK.L3).toBeGreaterThan(EVIDENCE_RANK.L2);
  });

  it('adds the load and model notes and the engine notes to the caveats', () => {
    const noisy: PlanResult = { ...plan, notes: ['Existing load alone peaks at 95% of F64, above the 80% ceiling.'] };
    const summary = summarizePlan(scenario, noisy, {
      level: 'L1',
      baselineNote: 'Existing load was read from FUAM and the data is stale.',
      profileNote: 'Model profile "Sales": complexity 58 of 100.',
    });
    expect(summary.caveats).toEqual([
      evidenceSentence('L1'),
      'Existing load was read from FUAM and the data is stale.',
      'Model profile "Sales": complexity 58 of 100.',
      'Forecast confidence: not calibrated with pilot measurements.',
      'Every AI figure includes a 25% margin on its CU-seconds (DAX and data agent): it makes the sizing safer, not the estimate more accurate.',
      'Existing load alone peaks at 95% of F64, above the 80% ceiling.',
    ]);
  });

  it('says when only the DAX queries are counted, so the agent does not present the forecast as the whole cost', async () => {
    const daxOnly: Scenario = { ...scenario, workloads: scenario.workloads.map((w) => ({ ...w, agentOnThisCapacity: false })) };
    const daxPlan = await computePlan(daxOnly);
    const summary = summarizePlan(daxOnly, daxPlan, evidence());
    expect(summary.caveats.join(' ')).toMatch(/Only the DAX queries are counted. The data agent’s own token cost is not/);
    expect(summary.agentSharePct).toBe(0);
    expect(ForecastSummarySchema.safeParse(summary).success).toBe(true);
    // The plan that counts the data agent does not say it.
    expect(summarizePlan(scenario, plan, evidence()).caveats.join(' ')).not.toMatch(/Only the DAX queries are counted/);
  });

  it('rounds to sensible precision', () => {
    const summary = summarizePlan(scenario, plan, evidence());
    const decimals = (value: number) => (String(value).split('.')[1] ?? '').length;
    expect(decimals(summary.planningPeakPctOnCurrent)).toBeLessThanOrEqual(1);
    expect(decimals(summary.pDelayOnCurrentPct)).toBeLessThanOrEqual(1);
    expect(decimals(summary.addedAverageCu)).toBeLessThanOrEqual(2);
    expect(Number.isInteger(summary.dailyQuestions)).toBe(true);
  });
});

describe('summarizePlan: a borderline recommendation', () => {
  const edge = { sku: 'F128', planningPeakPct: 77.34, ceilingPct: 80, errorPts: 2.4, withinPts: 4.8, saferSku: 'F256', saferPeakPct: 38.67 };
  const borderlinePlan = (): PlanResult => ({ ...plan, recommended: plan.metrics.find((m) => m.sku === 'F128') ?? null, borderline: edge });

  it('carries the marker the contract accepts: the size, its peak, the ceiling, the error and the safer size, rounded', () => {
    const summary = summarizePlan(scenario, borderlinePlan(), evidence());
    expect(ForecastSummarySchema.safeParse(summary).success).toBe(true);
    expect(summary.borderline).toEqual({ sku: 'F128', planningPeakPct: 77.3, ceilingPct: 80, errorPts: 2.4, saferSku: 'F256', saferPeakPct: 38.7 });
  });

  it('says it in the headline, so an answer that quotes the headline says it, and in the caveats, in full', () => {
    const summary = summarizePlan(scenario, borderlinePlan(), evidence());
    expect(summary.headline).toBe('Move from F64 to F128 to keep the planned AI workload within the 80% ceiling. Borderline: F256 is the safer choice.');
    const caveat = summary.caveats.find((c) => c.startsWith('Borderline. '));
    expect(caveat).toContain('within 4.8 points of your 80% ceiling');
    expect(caveat).toContain('F256 is the safer choice (P95 peak 38.7%)');
  });

  it('names no size up for the largest capacity, and says so', () => {
    const largest: PlanResult = { ...plan, recommended: plan.metrics.find((m) => m.sku === 'F2048') ?? null, borderline: { ...edge, sku: 'F2048', saferSku: null, saferPeakPct: null } };
    const summary = summarizePlan(scenario, largest, evidence());
    expect(ForecastSummarySchema.safeParse(summary).success).toBe(true);
    expect(summary.borderline).toMatchObject({ sku: 'F2048', saferSku: null, saferPeakPct: null });
    expect(summary.headline).toMatch(/Borderline: there is no larger capacity to name\.$/);
  });

  it('has no marker for a recommendation with room, and the headline is the plain one', () => {
    const summary = summarizePlan(scenario, { ...plan, borderline: null }, evidence());
    expect(summary).not.toHaveProperty('borderline');
    expect(summary.headline).not.toMatch(/Borderline/);
    expect(summary.caveats.join(' ')).not.toMatch(/Borderline/);
  });
});

describe('computePlan', () => {
  it('computes the same plan as the planner for the same scenario and seed', async () => {
    const again = await computePlan(scenario);
    expect(again.current.planningPeakPct).toBe(plan.current.planningPeakPct);
    expect(again.recommended?.sku).toBe(plan.recommended?.sku);
  });

  it('stops when it is cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await computePlan(scenario, controller.signal).catch((e: unknown) => e);
    expect(isAbortError(error)).toBe(true);
  });
});
