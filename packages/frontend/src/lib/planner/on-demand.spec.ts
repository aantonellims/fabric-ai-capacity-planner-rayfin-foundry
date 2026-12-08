import { describe, expect, it } from 'vitest';

import { summarizePlan } from '@/lib/advisor/forecast';
import { agentCostOf, withAgentCost } from '@/lib/flow/workloads';

import { addedLoad, buildPlan } from './plan';
import { buildSimulationRequest, defaultScenario, parseScenario } from './scenario';
import { simulateAll } from './simulate';
import { buildSummary } from './summary';
import type { ParametricProfile, Scenario } from './types';

/** Invented: 60 people asking 10 questions a day of an agent whose own rows cost 900 CU-s a question; the DAX it writes is interactive. */
function planned(onDemand: boolean): Scenario {
  const base = defaultScenario();
  const profile: ParametricProfile = { kind: 'parametric', id: 'agent', name: 'Orders', queriesPerQuestion: 2, daxCuMedian: 0.6, daxCuP95: 2, agentCuSeconds: 900 };
  return {
    ...base,
    policy: { ...base.policy, runs: 60, aiMarginPct: 0 },
    profiles: [profile],
    workloads: [
      {
        id: 'w',
        name: 'Orders agent',
        mode: 'data-agent',
        dailyActiveUsers: 60,
        questionsPerUserPerDay: 10,
        profileId: 'agent',
        daxOnThisCapacity: true,
        agentOnThisCapacity: true,
        ...(onDemand ? { agentOnDemand: true } : {}),
      },
    ],
  };
}

const run = (scenario: Scenario) => simulateAll(buildSimulationRequest(scenario))[0];

describe('a data agent billed on demand', () => {
  it('leaves the capacity exactly the agent’s part lighter, run by run, and keeps the DAX where it was', () => {
    const capacity = run(planned(false));
    const demand = run(planned(true));
    expect(capacity.onDemandTotal).toBeUndefined();
    expect(demand.onDemandTotal).toHaveLength(demand.runs);
    for (let i = 0; i < capacity.runs; i += 1) {
      // The same random days: what the capacity bills for the agent is what leaves it, to the last CU-second.
      expect(demand.onDemandTotal![i]).toBeCloseTo(capacity.backgroundTotal[i], 6);
      expect(demand.backgroundTotal[i]).toBe(0);
      expect(demand.backgroundPerTimepoint[i]).toBe(0);
      expect(capacity.backgroundPerTimepoint[i] * 2880).toBeCloseTo(demand.onDemandTotal![i], 6);
      expect(demand.interactiveTotal[i]).toBe(capacity.interactiveTotal[i]);
      expect(Array.from(demand.interactive[i])).toEqual(Array.from(capacity.interactive[i]));
    }
  });

  it('shows the agent’s CU-s as a line of their own, and none of them in the load on the capacity', () => {
    const capacity = addedLoad(run(planned(false)), 0.95);
    const demand = addedLoad(run(planned(true)), 0.95);
    expect(capacity.onDemandCuSecondsPerDay).toBeUndefined();
    expect(demand.onDemandCuSecondsPerDay).toBeCloseTo(capacity.backgroundCuSecondsPerDay, 6);
    expect(demand.backgroundCuSecondsPerDay).toBe(0);
    expect(demand.averageCu).toBeCloseTo(demand.interactiveAverageCu, 9);
    expect(demand.averageCu).toBeLessThan(capacity.averageCu);
    expect(demand.peakCu).toBeLessThan(capacity.peakCu);
  });

  it('makes the forecast lighter on every size, and never heavier', () => {
    const capacity = buildPlan(planned(false), simulateAll(buildSimulationRequest(planned(false))));
    const demand = buildPlan(planned(true), simulateAll(buildSimulationRequest(planned(true))));
    expect(demand.metrics).toHaveLength(capacity.metrics.length);
    for (let i = 0; i < capacity.metrics.length; i += 1) {
      expect(demand.metrics[i].planningPeakPct).toBeLessThanOrEqual(capacity.metrics[i].planningPeakPct);
    }
    expect(demand.added.onDemandCuSecondsPerDay).toBeGreaterThan(0);
    expect(demand.added.dailyQuestions).toBeCloseTo(capacity.added.dailyQuestions, 6);
  });

  it('leaves the sensitivity without a data agent line when the agent is on demand: moving its cost moves nothing on the capacity', () => {
    const capacity = buildPlan(planned(false), simulateAll(buildSimulationRequest(planned(false))));
    const demand = buildPlan(planned(true), simulateAll(buildSimulationRequest(planned(true))));
    expect(capacity.sensitivity.some((row) => /data agent/i.test(row.label))).toBe(true);
    expect(demand.sensitivity.some((row) => /data agent/i.test(row.label))).toBe(false);
  });

  it('counts the margin on the on-demand CU-s too, so the line says what the plan holds', () => {
    const scenario = planned(true);
    const padded = { ...scenario, policy: { ...scenario.policy, aiMarginPct: 25 } };
    const plain = buildPlan(scenario, simulateAll(buildSimulationRequest(scenario)));
    const withMargin = buildPlan(padded, simulateAll(buildSimulationRequest(padded)));
    expect(withMargin.added.onDemandCuSecondsPerDay! / plain.added.onDemandCuSecondsPerDay!).toBeCloseTo(1.25, 6);
  });

  it('says so in the copied summary, as CU-s that are not on this capacity', () => {
    const scenario = planned(true);
    const plan = buildPlan(scenario, simulateAll(buildSimulationRequest(scenario)));
    const text = buildSummary(scenario, plan);
    expect(text).toMatch(/billed on demand/i);
    expect(text).toMatch(/not on this capacity/i);
    const onCapacity = planned(false);
    expect(buildSummary(onCapacity, buildPlan(onCapacity, simulateAll(buildSimulationRequest(onCapacity))))).not.toMatch(/billed on demand/i);
  });

  it('is saved with the scenario and read back, and a file that says nothing is billed on the capacity', () => {
    const saved = JSON.stringify(planned(true));
    const read = parseScenario(saved);
    expect(read.ok && read.scenario.workloads[0].agentOnDemand).toBe(true);
    const plain = parseScenario(JSON.stringify(planned(false)));
    expect(plain.ok && plain.scenario.workloads[0].agentOnDemand).toBeFalsy();
    const odd = parseScenario(JSON.stringify({ ...planned(true), workloads: [{ ...planned(true).workloads[0], agentOnDemand: 'yes' }] }));
    expect(odd.ok && odd.scenario.workloads[0].agentOnDemand).toBeFalsy();
    // Where an agent is billed means nothing for one that is not counted: a file that says both keeps neither.
    const notCounted = parseScenario(JSON.stringify({ ...planned(true), workloads: [{ ...planned(true).workloads[0], agentOnThisCapacity: false }] }));
    expect(notCounted.ok && notCounted.scenario.workloads[0].agentOnDemand).toBeFalsy();
  });

  it('is given to the Advisor as on-demand CU-s apart from the load, with a sentence that says so', () => {
    const scenario = planned(true);
    const plan = buildPlan(scenario, simulateAll(buildSimulationRequest(scenario)));
    const summary = summarizePlan(scenario, plan, { level: 'L2', baselineNote: null, profileNote: null });
    expect(summary.onDemandCuSecondsPerDay).toBeGreaterThan(0);
    expect(summary.agentSharePct).toBe(0);
    expect(summary.caveats.join(' ')).toMatch(/billed on demand \(preview\)/);
    expect(summary.caveats.join(' ')).toMatch(/not on this capacity/);
    const onCapacity = planned(false);
    const plain = summarizePlan(onCapacity, buildPlan(onCapacity, simulateAll(buildSimulationRequest(onCapacity))), { level: 'L2', baselineNote: null, profileNote: null });
    expect(plain).not.toHaveProperty('onDemandCuSecondsPerDay');
    expect(plain.agentSharePct).toBeGreaterThan(0);
  });

  it('is chosen for every workload at once, leaves the figure and its basis alone, and goes when the agent is not counted', () => {
    const base = planned(false);
    const chosen = withAgentCost(base, { onDemand: true });
    expect(chosen.workloads.every((w) => w.agentOnDemand === true)).toBe(true);
    expect(chosen.profiles).toEqual(base.profiles);
    expect(agentCostOf(chosen)).toMatchObject({ counted: true, onDemand: true, cuSeconds: 900 });
    const back = withAgentCost(chosen, { onDemand: false });
    expect(back.workloads[0]).not.toHaveProperty('agentOnDemand');
    expect(withAgentCost(chosen, { counted: false }).workloads[0]).not.toHaveProperty('agentOnDemand');
    expect(agentCostOf(withAgentCost(chosen, { counted: false }))).toMatchObject({ counted: false, onDemand: false });
  });
});
