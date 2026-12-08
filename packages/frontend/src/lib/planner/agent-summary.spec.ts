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
  precisionPct: 15.06,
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
      'Data agent cost per question: 909 CU-s, measured on 10 questions, 8 Dec 2026 (Contoso orders agent): the agent’s own rows, from which the forecast draws each question. The mean is good to about 15% (one standard error).'
    );
    expect(dax).toBe('DAX: 1.4 queries per question at 0.71 CU-s each, from the same measurement, read from the capacity events of the accelerator.');
  });

  it('says that the forecast draws each question only while it does: with the questions gone the figure is an average with the spread that is assumed', () => {
    const { scenario } = withMeasurementFile(costedScenario(), figures());
    const [agent] = measuredAgentSentences({ ...scenario.profiles[0], agentSamples: undefined } as typeof scenario.profiles[0]);
    expect(agent).toContain('measured on 10 questions, 8 Dec 2026 (Contoso orders agent)');
    expect(agent).not.toContain('draws each question');
    expect(agent).toContain('the forecast takes the average and assumes the spread');
  });

  it('does not write a spread that means nothing: none from questions that cost the same, and no 100% for a spread as large as the mean', () => {
    const same = withMeasurementFile(costedScenario(), figures({ questions: 4, agentCuSeconds: 500, agentSamples: [500, 500, 500, 500] })).scenario;
    expect(measuredAgentSentences(same.profiles[0])[0]).toContain('The questions all cost the same, so their average has no spread to show.');
    const wide = withMeasurementFile(costedScenario(), figures({ questions: 3, agentCuSeconds: 100, agentSamples: [0, 0, 300] })).scenario;
    const [line] = measuredAgentSentences(wide.profiles[0]);
    expect(line).toContain('The questions differ so much that their average is not steady: it can be as far from another run’s as the figure itself.');
    expect(line).not.toMatch(/100%/);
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
