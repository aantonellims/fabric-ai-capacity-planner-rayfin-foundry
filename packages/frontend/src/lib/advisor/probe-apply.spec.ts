import { describe, expect, it } from 'vitest';

import { defaultScenario } from '@/lib/planner/scenario';

import { costArrival, probeCostPatch } from './probe-apply';
import type { ProbeCostsCard } from './tools';

const costs: ProbeCostsCard = {
  planId: 'plan-1',
  modelArtifactId: '11111111-2222-3333-4444-555555555555',
  modelName: 'Sales model',
  averageCuSeconds: 0.5,
  medianCuSeconds: 0.4,
  p95CuSeconds: 1.2,
  queries: 12,
  tiers: [],
  caveats: [],
};

describe('what to wait for before the cost of test queries is there', () => {
  it('says seconds when the capacity events hold it, whenever the run ended', () => {
    const text = 'The capacity events hold what a query cost 10 to 20 seconds after it ended, and the app reads them by itself.';
    expect(costArrival('events', '2026-11-13T10:00:05.000Z')).toBe(text);
    expect(costArrival('events', null)).toBe(text);
  });

  it('says 15 to 60 minutes for the Capacity Metrics app, and from about when once the end of the run is known', () => {
    expect(costArrival('capacity-metrics', '2026-11-13T10:00:05.000Z')).toMatch(
      /^The Capacity Metrics app reports what a query cost 15 to 60 minutes after it ran, so from about \d{2}:\d{2} to \d{2}:\d{2}\.$/
    );
    expect(costArrival('capacity-metrics', null)).toBe('The Capacity Metrics app reports what a query cost 15 to 60 minutes after it ran.');
    expect(costArrival('capacity-metrics', 'not a date')).toBe('The Capacity Metrics app reports what a query cost 15 to 60 minutes after it ran.');
  });
});

describe('the change that puts the measured cost in the plan', () => {
  const target = defaultScenario().workloads[0];

  it('says in the rationale where the average was read from', () => {
    expect(probeCostPatch({ ...costs, source: 'events' }, target).rationale).toBe(
      'The average of 12 test queries on the model, read from the capacity events of the Capacity Events accelerator.'
    );
    expect(probeCostPatch({ ...costs, source: 'capacity-metrics' }, target).rationale).toBe('The average of 12 test queries on the model, read from the Capacity Metrics app.');
    // A result that does not say (the advisor's own reads before the source was recorded) keeps the Capacity Metrics wording.
    expect(probeCostPatch(costs, target).rationale).toBe('The average of 12 test queries on the model, read from the Capacity Metrics app.');
  });

  it('gives the target workload the average as measured evidence', () => {
    expect(probeCostPatch({ ...costs, queries: 1 }, target)).toMatchObject({
      title: 'Use the cost measured on Sales model',
      evidenceLevel: 'L2',
      workload: { id: target.id },
      cost: { daxCuAverage: 0.5 },
      rationale: expect.stringContaining('The average of 1 test query on the model'),
    });
  });
});
