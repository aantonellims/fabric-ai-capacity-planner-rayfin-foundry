/**
 * A fake outside world for the model-first flow, shared by the specs that render it: a small tenant with two
 * capacities and three models, and a history that looks like a real capacity (205 data agent requests).
 */
import { vi } from 'vitest';

import { CREDENTIAL_REMEDY, type BaselineFailure } from '@/lib/advisor/baseline';
import type { CapacityBaseline } from '@/lib/advisor/contracts';
import { stubCapacityBaseline } from '@/lib/advisor/services';
import { EVERY_MODEL } from '@/lib/flow/allowance';
import { fuamFigures, heavyOf, summarizeAgents, usageOf, type CostHistory, type Usage } from '@/lib/flow/history';
import type { CapacityInfo, Catalog, FlowServices } from '@/lib/flow/services';
import { quantileSorted } from '@/lib/planner/rng';

export const F8 = 'fab1c015-0000-4000-8000-000000000015';
export const OTHER = 'fab1c002-0000-4000-8000-000000000002';

export const model = (id: string, name: string, capacityId = F8) => ({
  id,
  name,
  workspaceId: 'ws',
  workspaceName: 'AI CU Planner',
  capacityId,
});
export const SALES = model('a0000000-0000-0000-0000-00000000000a', 'Sales');
export const FINANCE = model('b0000000-0000-0000-0000-00000000000b', 'Finance');
export const ELSEWHERE = model('c0000000-0000-0000-0000-00000000000c', 'Elsewhere', OTHER);

export const capacity = (over: Partial<CapacityInfo> = {}): CapacityInfo => ({
  id: F8,
  name: 'capacity001',
  state: 'Active',
  region: 'West US 3',
  sku: 'F8',
  skuSource: 'fabric',
  ...over,
});

export const CATALOG: Catalog = {
  models: [SALES, FINANCE, ELSEWHERE],
  capacities: [capacity(), capacity({ id: OTHER, name: 'other', sku: 'P1', skuSource: 'metrics' })],
  allowance: EVERY_MODEL,
};

export function hour(over: { itemId?: string; itemName?: string; operation: string; operations: number; cuSeconds: number; hourStartUtc?: string }) {
  return {
    itemId: over.itemId ?? 'agent-1',
    itemName: over.itemName ?? 'da_hr_workforce',
    operation: over.operation,
    hourStartUtc: over.hourStartUtc ?? '2026-11-11T09:00:00.000Z',
    cuSeconds: over.cuSeconds,
    operations: over.operations,
    durationSeconds: 0,
    p50DurationMs: 0,
    p90DurationMs: 0,
    avgDurationMs: 0,
  };
}

/** What a capacity spent on questions: `agentRequests` agent requests over `agentCu` CU-seconds, and Sales' DAX. */
export function historyOf(agentRequests: number, agentCu: number, queries = 156): CostHistory {
  return {
    window: { fromUtc: '2026-10-31T13:00:00.000Z', toUtc: '2026-11-14T13:00:00.000Z', days: 14 },
    ...summarizeAgents(agentRequests > 0 ? [hour({ operation: 'AI Query', operations: agentRequests, cuSeconds: agentCu })] : []),
    queries: {
      [SALES.id]: usageOf([hour({ itemId: SALES.id, operation: 'Query', operations: queries, cuSeconds: queries * 0.6 })]),
      [FINANCE.id]: usageOf([]),
    },
  };
}

/** The hours of Sales' queries behind `historyWithBurst`: 692 queries in four hours on the 12th, and 3 of 1.2 CU-seconds every working hour otherwise. */
function burstRows() {
  const at = (day: number, h: number) => `2026-11-${String(day).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00.000Z`;
  return [
    ...[80, 234, 232, 146].map((operations, i) => hour({ itemId: SALES.id, operation: 'Query', operations, cuSeconds: operations * 0.01, hourStartUtc: at(12, 20 + i) })),
    ...Array.from({ length: 96 }, (_, i) => hour({ itemId: SALES.id, operation: 'Query', operations: 3, cuSeconds: 3.6, hourStartUtc: at(1 + Math.floor(i / 8), 9 + (i % 8)) })),
  ];
}

/**
 * A history in which most of Sales' queries (692 of 980) ran in four hours on one day and cost almost nothing
 * each, as on a model that was tested by a script, while the others cost 1.2 CU-seconds on average.
 */
export function historyWithBurst(): CostHistory {
  return { ...historyOf(205, 899_830), queries: { [SALES.id]: usageOf(burstRows()), [FINANCE.id]: usageOf([]) } };
}

/** `historyWithBurst`, with the Capacity Metrics list of costly queries: Sales has one at 15 CU-seconds. */
export function historyWithHeavy(): CostHistory {
  const base = historyWithBurst();
  const usage = base.queries[SALES.id];
  const heavy = heavyOf([{ itemId: SALES.id, startUtc: '2026-11-14T18:32:13.000Z', cuSeconds: 15.008, durationSeconds: 1, status: 'Success' }], usage);
  return { ...base, queries: { ...base.queries, [SALES.id]: { ...usage, heavy } } };
}

/**
 * `historyWithBurst`, once the daily item history says that the 692 queries of the spell had no user and cost 6.92
 * CU-seconds in all. They are not counted, so Sales' 288 other queries (1.2 CU-seconds each) are what its average is
 * over.
 */
export function historyWithoutUser(): CostHistory {
  return { ...historyOf(205, 899_830), queries: { [SALES.id]: usageOf(burstRows(), { operations: 692, cuSeconds: 6.92 }), [FINANCE.id]: usageOf([]) } };
}

export const failure = (over: Partial<BaselineFailure> = {}): BaselineFailure => ({
  ok: false,
  code: 'unavailable',
  message: 'The sign-in has expired.',
  remedy: CREDENTIAL_REMEDY,
  ...over,
});

/**
 * What FUAM gives of a history: the same operations and CU-seconds, added up by the day, so no median, 95th
 * percentile, heaviest hour, costly queries or operations with no user, and a spell of queries that ran together
 * can only be seen by the day.
 */
export function historyFromFuam(history: CostHistory = historyOf(205, 899_830)): CostHistory {
  const daily = (usage: Usage): Usage => ({
    ...usage,
    median: null,
    p95: null,
    heaviestHour: null,
    burst: usage.burst === null ? null : { ...usage.burst, unit: 'day' },
    heavy: null,
    withoutUser: null,
  });
  return {
    ...history,
    agent: daily(history.agent),
    agents: history.agents.map((agent) => ({ ...agent, ...daily(agent) })),
    queries: Object.fromEntries(Object.entries(history.queries).map(([id, usage]) => [id, daily(usage)])),
  };
}

/**
 * `historyFromFuam`, with the days FUAM keeps behind Sales' queries: six days with 6, 8, 12, 20, 40 and 70 queries at
 * 2.4, 1.5, 1.2, 0.6, 0.45 and 0.3 CU-seconds each (0.59 on average). Six days are enough for a P95 by day: sorted by
 * their average and counted for their queries, the days reach 95% of the 156 queries at 1.5 CU-seconds, which the
 * 6-query day of 2.4 does not move.
 */
export function historyFromFuamDays(): CostHistory {
  const days = [
    ['2026-11-04', 6, 2.4],
    ['2026-11-06', 8, 1.5],
    ['2026-11-07', 12, 1.2],
    ['2026-11-11', 20, 0.6],
    ['2026-11-12', 40, 0.45],
    ['2026-11-13', 70, 0.3],
  ] as const;
  const rows = days.map(([day, operations, each]) => hour({ itemId: SALES.id, operation: 'Query', operations, cuSeconds: operations * each, hourStartUtc: `${day}T00:00:00.000Z` }));
  const usage = usageOf(rows);
  const base = historyFromFuam();
  return {
    ...base,
    queries: {
      ...base.queries,
      [SALES.id]: {
        ...usage,
        grain: 'day',
        days: days.map(([day, operations, each]) => ({ day, operations, neverStarted: 0, cuSeconds: operations * each })),
        median: null,
        heaviestHour: null,
        heavy: null,
        withoutUser: null,
      },
    },
  };
}

/**
 * `historyFromFuam`, with the daily rows FUAM keeps behind Sales' queries, as a real read has them, so its figures can be
 * made again for the days picked. Each row is a UTC day, its queries that ran and their CU seconds.
 */
export function historyFromFuamRows(days: readonly (readonly [day: string, queries: number, cuSeconds: number])[]): CostHistory {
  const rows = days.map(([day, operations, cuSeconds]) => hour({ itemId: SALES.id, operation: 'Query', operations, cuSeconds, hourStartUtc: `${day}T00:00:00.000Z` }));
  const base = historyFromFuam();
  const figures = fuamFigures(rows);
  return {
    ...base,
    queries: { ...base.queries, [SALES.id]: figures.queries },
    xmla: { [SALES.id]: figures.xmla },
    reads: { [SALES.id]: figures.reads },
    rows: { [SALES.id]: rows },
  };
}

/**
 * `historyFromFuam`, with the XMLA reads of Sales, which the average of its queries does not hold: 400 of them at 0.7
 * CU-seconds each, against the 156 queries at 0.6.
 */
export function historyWithXmla(): CostHistory {
  const base = historyFromFuam();
  const query = hour({ itemId: SALES.id, operation: 'Query', operations: 156, cuSeconds: 156 * 0.6 });
  const xmla = hour({ itemId: SALES.id, operation: 'XMLA Read Operation', operations: 400, cuSeconds: 280 });
  return { ...base, xmla: { [SALES.id]: usageOf([xmla]) }, reads: { [SALES.id]: usageOf([query, xmla]) } };
}

/**
 * A reading that holds every hour of fourteen days from a Monday, as a real one does: a working day carries the
 * stub's load and the weekend a fifth of it, so which days are chosen changes the load. Times are on the admin's
 * clock (UTC, as the specs' offset is 0). With `leadHours`, the reading starts that many hours before the Monday,
 * as one made in the evening does: its first and last days are then partial, and cannot be chosen.
 */
export function baselineWithDays(over: Partial<CapacityBaseline> = {}, leadHours = 0): CapacityBaseline {
  const stub = stubCapacityBaseline(over);
  const hourOfDay = (index: number) => (((index - leadHours) % 24) + 24) % 24;
  const values = Array.from({ length: 14 * 24 }, (_, index) => {
    const quiet = (((Math.floor((index - leadHours) / 24) % 7) + 7) % 7) >= 5;
    return Math.round(stub.hourlyAvgPct[hourOfDay(index)] * (quiet ? 0.2 : 1) * 10) / 10;
  });
  const perHour = (hour: number) => values.filter((_, index) => hourOfDay(index) === hour).sort((a, b) => a - b);
  return {
    ...stub,
    hourlyAvgPct: stub.hourlyAvgPct.map((_, hour) => perHour(hour).reduce((sum, value) => sum + value, 0) / 14),
    hourlyP95Pct: stub.hourlyAvgPct.map((_, hour) => quantileSorted(perHour(hour), 0.95)),
    hourlyCells: { startMs: Date.UTC(2026, 10, 2) - leadHours * 3_600_000, values },
    ...over,
  };
}

export function fakeFlowServices(over: Partial<FlowServices> = {}): FlowServices {
  return {
    loadCatalog: vi.fn(async () => ({ ok: true as const, catalog: CATALOG })),
    findModel: vi.fn(async () => ({ ok: true as const, models: [], note: null })),
    capacityOfModel: vi.fn(async () => null),
    readLoad: vi.fn(async (request) => ({
      ok: true as const,
      baseline: stubCapacityBaseline({ source: request.source, capacityName: request.capacityName, currentSku: request.sku }),
    })),
    readHistory: vi.fn(async () => ({ ok: true as const, history: historyOf(205, 899_830) })),
    readSecurity: vi.fn(async () => ({ rls: false, reason: null, aborted: false })),
    ...over,
  };
}
