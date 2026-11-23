import { describe, expect, it } from 'vitest';

import type { ProbeStatus } from '@/hooks/use-advisor';

import { questionRows } from './question-rows';
import type { ProbeCostsCard } from './tools';
import type { ProbePlan } from './probes';
import type { ProbeRunSummary } from './services';

const plan: ProbePlan = {
  id: 'plan-1',
  modelArtifactId: '5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab',
  modelName: 'Retail',
  repeats: 1,
  origin: 'questions',
  questions: { asked: 4, unanswered: [{ id: 'q4', text: 'How many refunds?', reason: 'No table of refunds.' }] },
  patterns: [
    { id: 'q1', tier: 'aggregate', description: 'Total sales?', dax: 'EVALUATE ROW("t", [Total Sales])', weight: 1 / 3, executions: 1, reach: { tables: 0, columns: 0 }, complexity: 'simple' },
    { id: 'q2', tier: 'slice', description: 'Sales by category?', dax: 'EVALUATE SUMMARIZECOLUMNS(...)', weight: 1 / 3, executions: 1, reach: { tables: 1, columns: 1 }, complexity: 'medium' },
    { id: 'q3', tier: 'slice', description: 'Sales by region?', dax: 'EVALUATE SUMMARIZECOLUMNS(...)', weight: 1 / 3, executions: 1, reach: { tables: 1, columns: 1 } },
  ],
  totalExecutions: 3,
  warnings: [],
};

const execution = (patternId: string, ok: boolean | null) => ({ patternId, tier: 'slice' as const, startedAt: '2026-11-19T10:00:00.000Z', endedAt: '2026-11-19T10:00:01.000Z', ok });
const run = (executions: ProbeRunSummary['executions']): ProbeRunSummary => ({ executions, executed: executions.length, failed: 0, skipped: 0, errors: [], startedAt: null, endedAt: null });
const costs = (patterns: { id: string; meanCuSeconds: number }[]): ProbeCostsCard => ({
  planId: 'plan-1',
  modelArtifactId: plan.modelArtifactId,
  modelName: 'Retail',
  averageCuSeconds: 1,
  medianCuSeconds: 1,
  p95CuSeconds: 2,
  queries: patterns.length,
  tiers: [],
  patterns: patterns.map((p) => ({ ...p, executions: 1, lowCuSeconds: p.meanCuSeconds, highCuSeconds: p.meanCuSeconds })),
  caveats: [],
});
const status = (over: Partial<ProbeStatus> = {}): ProbeStatus => ({
  messageId: 'm1',
  modelArtifactId: plan.modelArtifactId,
  modelName: 'Retail',
  plan,
  run: null,
  origin: 'questions',
  phase: 'running',
  via: 'events',
  ran: 0,
  planned: 3,
  finishedAt: null,
  checkedAt: null,
  reading: false,
  issue: null,
  costs: null,
  ...over,
});

describe('what became of each question', () => {
  it('has nothing for a run of test queries, or no run', () => {
    expect(questionRows(null)).toEqual([]);
    expect(questionRows(status({ origin: 'test-queries' }))).toEqual([]);
  });

  it('lists every question in the admin’s order, the unanswered one with its reason', () => {
    const rows = questionRows(status());
    expect(rows.map((r) => r.id)).toEqual(['q1', 'q2', 'q3', 'q4']);
    expect(rows[3]).toMatchObject({ state: 'unanswered', reason: 'No table of refunds.', dax: null });
    expect(rows[0]).toMatchObject({ text: 'Total sales?', complexity: 'simple', dax: 'EVALUATE ROW("t", [Total Sales])' });
  });

  it('is waiting for the run to start while the queries have not run', () => {
    expect(questionRows(status()).slice(0, 3).map((r) => r.state)).toEqual(['waiting', 'waiting', 'waiting']);
  });

  it('says which query failed, which never ran, and which wait for their cost', () => {
    const rows = questionRows(status({ run: run([execution('q1', true), execution('q2', false)]), phase: 'waiting' }));
    expect(rows.slice(0, 3).map((r) => r.state)).toEqual(['reading', 'failed', 'skipped']);
  });

  it('gives the cost of each question that was matched, and says which had none recorded', () => {
    const rows = questionRows(status({ run: run([execution('q1', true), execution('q2', true), execution('q3', true)]), phase: 'ready', costs: costs([{ id: 'q1', meanCuSeconds: 0.5 }, { id: 'q3', meanCuSeconds: 3.2 }]) }));
    expect(rows.slice(0, 3).map((r) => [r.state, r.cuSeconds])).toEqual([['measured', 0.5], ['no-cost', null], ['measured', 3.2]]);
  });
});
