import { describe, expect, it } from 'vitest';

import { measuredAgentSentences } from './agent-basis';
import { withMeasurementFile, withTypedMeasurement } from './agent-cost';
import type { MeasurementFigures } from './measurement';
import { buildPlan } from './plan';
import { buildSimulationRequest } from './scenario';
import { simulateAll } from './simulate';
import { buildSummary } from './summary';
import type { Scenario } from './types';
import { costedScenario } from '@/test/costed';

const figures = (over: Partial<MeasurementFigures> = {}): MeasurementFigures => ({
  questions: 10,
  measuredOn: '2026-12-08',
  agentName: 'Contoso orders agent',
  agentCuSeconds: 909,
  agentSamples: [400, 1000, 1250, 60, 1300, 900, 1100, 880, 1500, 700],
  precisionPct: 11.6,
  meanBillingRows: 2,
  meanDaxQueries: 1.4,
  daxQueries: 14,
  daxCuSecondsTotal: 10,
  daxCuPerQuery: 10 / 14,
  ...over,
});

const planOf = (scenario: Scenario) => {
  const small = { ...scenario, policy: { ...scenario.policy, runs: 30 }, workloads: scenario.workloads.map((w) => ({ ...w, dailyActiveUsers: 50, questionsPerUserPerDay: 4 })) };
  return { scenario: small, plan: buildPlan(small, simulateAll(buildSimulationRequest(small))) };
};

describe('what the plan says of a measured data agent cost', () => {
  it('says how many questions it is the mean of, the day, the agent, and that the DAX is counted apart', () => {
    const { scenario } = withMeasurementFile(costedScenario(), figures());
    const [agent, dax] = measuredAgentSentences(scenario.profiles[0]);
    expect(agent).toBe(
      'Data agent cost per question: 909 CU-s, measured on 10 questions, 8 Dec 2026 (Contoso orders agent): the agent’s own rows, from which the forecast draws each question. The mean is good to about 12% (one standard error).'
    );
    expect(dax).toBe('DAX: 1.4 queries per question at 0.71 CU-s each, from the same measurement, read from the capacity events of the accelerator.');
  });

  it('says of a figure the admin typed that it has no spread to show', () => {
    const scenario = withTypedMeasurement(costedScenario(), { cuSeconds: 1200, questions: 12, measuredOn: '2026-12-01', method: 'capacity-metrics' });
    expect(measuredAgentSentences(scenario.profiles[0])).toEqual([
      'Data agent cost per question: 1,200 CU-s, a figure measured on 12 questions, 1 Dec 2026, with the Capacity Metrics app and typed in: its spread is not known.',
    ]);
  });

  it('says nothing of a cost nobody measured', () => {
    expect(measuredAgentSentences(costedScenario().profiles[0])).toEqual([]);
    expect(measuredAgentSentences(undefined)).toEqual([]);
  });

  it('is in the copied summary, beside what the data agent adds', () => {
    const { scenario, plan } = planOf(withMeasurementFile(costedScenario(), figures()).scenario);
    const summary = buildSummary(scenario, plan);
    expect(summary).toContain('- Data agent cost per question: 909 CU-s, measured on 10 questions, 8 Dec 2026 (Contoso orders agent)');
    expect(summary).toContain('- DAX: 1.4 queries per question at 0.71 CU-s each, from the same measurement');
    expect(summary.indexOf('Data agent cost per question')).toBeGreaterThan(summary.indexOf('## What the AI workload adds'));
    expect(summary.indexOf('Data agent cost per question')).toBeLessThan(summary.indexOf('## Capacity check'));
  });

  it('is not in the summary of a plan that is not measured, or that does not count the data agent', () => {
    const plain = planOf(costedScenario());
    expect(buildSummary(plain.scenario, plain.plan)).not.toContain('Data agent cost per question');
    const measured = withMeasurementFile(costedScenario(), figures()).scenario;
    const uncounted = planOf({ ...measured, workloads: measured.workloads.map((w) => ({ ...w, agentOnThisCapacity: false })) });
    expect(buildSummary(uncounted.scenario, uncounted.plan)).not.toContain('Data agent cost per question');
  });
});
