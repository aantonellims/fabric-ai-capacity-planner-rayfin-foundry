/**
 * A file of the kind `scripts/measure-data-agent.mjs` writes, for the specs: invented names and ids, two questions, a summary that
 * is what the questions give (the planner refuses a file whose summary is not).
 */
export function measurementFile(): Record<string, unknown> {
  return {
    schema: 'ai-capacity-planner/data-agent-measurement/1',
    measuredAt: '2026-12-08T11:00:30Z',
    agent: { workspaceId: '11111111-2222-4333-8444-555555555555', agentId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', name: 'Contoso orders agent' },
    events: { source: 'capacity events (accelerator)', latencyAllowanceSeconds: 75 },
    questions: [
      { id: 'q1', askedAt: '2026-12-08T10:00:00.000Z', answeredAt: '2026-12-08T10:00:10.000Z', agentCuSeconds: 400, agentBillingRows: 2, background: true, daxQueries: 1, daxCuSeconds: 0.5, totalCuSeconds: 400.5, toolCalls: 1 },
      { id: 'q2', askedAt: '2026-12-08T10:02:00.000Z', answeredAt: '2026-12-08T10:02:10.000Z', agentCuSeconds: 600, agentBillingRows: 3, background: true, daxQueries: 2, daxCuSeconds: 1, totalCuSeconds: 601, toolCalls: 1 },
    ],
    summary: { questions: 2, meanCuSeconds: 500.75, medianCuSeconds: 500.75, p95CuSeconds: 590.975, maxCuSeconds: 601, meanDaxQueries: 1.5, meanDaxCuSeconds: 0.75, meanToolCalls: 1, meanBillingRows: 2.5 },
  };
}

export const measurementFileOf = (content: unknown = measurementFile(), name = 'measurement.json') =>
  new File([typeof content === 'string' ? content : JSON.stringify(content)], name, { type: 'application/json' });
