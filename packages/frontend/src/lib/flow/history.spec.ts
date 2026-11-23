import { describe, expect, it, vi } from 'vitest';

import { BaselineQueryError, CREDENTIAL_REMEDY, type DaxExecutor } from '@/lib/advisor/baseline';
import { HEAVY_ROW_LIMIT, type HourRow } from '@/lib/advisor/probe-costs';
import { DAX_TAIL, daxMean } from '@/lib/planner/dax-cost';
import type { ParametricProfile } from '@/lib/planner/types';

import {
  BURST_MIN_QUERIES,
  HEAVY_TIMEOUT_MS,
  MIN_AGENT_REQUESTS,
  MIN_QUERIES,
  NO_USER_TIMEOUT_MS,
  availableBases,
  buildFuamDayQuery,
  calibrationFor,
  costFor,
  daxUsable,
  executedOf,
  heavyOf,
  profileFromHistory,
  readCostHistory as readHistory,
  scopeHistory,
  summarizeAgents,
  summarizeQueries,
  usageOf,
  withoutUserOf,
  type CostHistory,
  type CostBasis,
  type HistoryScope,
} from './history';

/** The reader of the hourly table of the Capacity Metrics model: what most tests here are about. FUAM has its own reader, tested apart. */
const readCostHistory = (request: Omit<Parameters<typeof readHistory>[0], 'source'>) => readHistory({ source: 'capacity-metrics', ...request });

const CAPACITY = 'FAB1C015-0000-4000-8000-000000000015';
const WORKSPACE = 'FAB1C011-0000-4000-8000-000000000011';
const MODEL = 'fab1c019-0000-4000-8000-000000000019';
const AGENT_A = 'a0000000-0000-0000-0000-00000000000a';
const AGENT_B = 'b0000000-0000-0000-0000-00000000000b';

function hour(over: Partial<HourRow> = {}): HourRow {
  return {
    itemId: AGENT_A,
    itemName: 'da_hr_workforce',
    operation: 'AI Query',
    hourStartUtc: '2026-11-11T09:00:00.000Z',
    cuSeconds: 3000,
    operations: 1,
    durationSeconds: 0,
    p50DurationMs: 0,
    p90DurationMs: 0,
    avgDurationMs: 0,
    ...over,
  };
}

/** A row as the model answers it. */
function raw(row: HourRow, shiftHours = 0) {
  const at = new Date(Date.parse(row.hourStartUtc) + shiftHours * 3_600_000).toISOString().replace('Z', '').replace(/\.000$/, '');
  return {
    '[itemId]': row.itemId.toUpperCase(),
    '[itemName]': row.itemName ?? null,
    '[operation]': row.operation,
    '[hourStartUtc]': at,
    '[cuSeconds]': row.cuSeconds,
    '[operations]': row.operations,
    '[durationSeconds]': 0,
    '[p50DurationMs]': 0,
    '[p90DurationMs]': 0,
    '[avgDurationMs]': 0,
    ...(row.outcomes
      ? {
          '[success]': row.outcomes.success,
          '[failed]': row.outcomes.failed,
          '[cancelled]': row.outcomes.cancelled,
          '[rejected]': row.outcomes.rejected,
          '[invalid]': row.outcomes.invalid,
        }
      : {}),
    ...(row.users !== undefined ? { '[users]': row.users } : {}),
  };
}

/** A row of the item history table as the model answers it: one costly query of a model. */
function heavyRaw(itemId: string, startUtc: string, cuSeconds: number, user = 'admin@contoso.com', operation = 'Query') {
  return {
    '[key]': `${CAPACITY}${WORKSPACE}${itemId.toUpperCase()}Dataset${operation}${user}Interactive`,
    '[startUtc]': startUtc,
    '[cuSeconds]': cuSeconds,
    '[durationSeconds]': 1,
    '[status]': 'Success',
  };
}

/** A row of the daily item history as the model answers it: the queries of a model that one user ran (none, when `user` is empty) on a day. */
function noUserRaw(itemId: string, day: string, operations: number, cuSeconds: number, user = '') {
  return {
    '[key]': `${CAPACITY}${WORKSPACE}${itemId.toUpperCase()}DatasetQuery${user}Interactive`,
    '[day]': `${day}T00:00:00`,
    '[operations]': operations,
    '[cuSeconds]': cuSeconds,
  };
}

describe('usageOf', () => {
  it('counts operations and CU, and gives the mean over the window', () => {
    const usage = usageOf([hour({ operations: 10, cuSeconds: 30_000 }), hour({ operations: 30, cuSeconds: 60_000, hourStartUtc: '2026-11-11T10:00:00.000Z' })]);
    expect(usage.operations).toBe(40);
    expect(usage.cuSeconds).toBe(90_000);
    expect(usage.mean).toBe(2250);
    expect(usage.hours).toBe(2);
    expect(usage.firstHourUtc).toBe('2026-11-11T09:00:00.000Z');
    expect(usage.lastHourUtc).toBe('2026-11-11T10:00:00.000Z');
  });

  it('weights the median and the P95 of the hourly means by the operations of each hour', () => {
    // 1 operation at 100, 99 operations at 10: the typical operation costs 10, the P95 still 10 (95 of 100 are at 10).
    const usage = usageOf([hour({ operations: 1, cuSeconds: 100 }), hour({ operations: 99, cuSeconds: 990, hourStartUtc: '2026-11-11T10:00:00.000Z' })]);
    expect(usage.median).toBe(10);
    expect(usage.p95).toBe(10);
    const heavy = usageOf([hour({ operations: 10, cuSeconds: 100 }), hour({ operations: 10, cuSeconds: 1000, hourStartUtc: '2026-11-11T10:00:00.000Z' })]);
    expect(heavy.median).toBe(10);
    expect(heavy.p95).toBe(100);
  });

  it('ignores hours without operations, and is empty for no rows', () => {
    expect(usageOf([hour({ operations: 0, cuSeconds: 50 })]).operations).toBe(0);
    expect(usageOf([])).toEqual({
      operations: 0,
      cuSeconds: 0,
      hours: 0,
      mean: null,
      median: null,
      p95: null,
      heaviestHour: null,
      firstHourUtc: null,
      lastHourUtc: null,
      burst: null,
      heavy: null,
      withoutUser: null,
    });
  });

  it('finds the hour whose queries cost the most each, with its queries, the earliest when two tie', () => {
    const usage = usageOf([
      hour({ operations: 10, cuSeconds: 100, hourStartUtc: '2026-11-11T09:00:00.000Z' }),
      hour({ operations: 2, cuSeconds: 40, hourStartUtc: '2026-11-12T10:00:00.000Z' }),
      hour({ operations: 4, cuSeconds: 80, hourStartUtc: '2026-11-13T10:00:00.000Z' }),
    ]);
    expect(usage.heaviestHour).toEqual({ hourUtc: '2026-11-12T10:00:00.000Z', operations: 2, mean: 20 });
  });
});

describe('heavyOf', () => {
  const usage = usageOf([hour({ operation: 'Query', operations: 953, cuSeconds: 360 })]);
  const row = (cuSeconds: number, startUtc = '2026-11-14T18:32:13.000Z') => ({
    itemId: MODEL,
    startUtc,
    cuSeconds,
    durationSeconds: 1,
    status: 'Success',
  });

  it('sums up the costly queries: how many, their average, the costliest and when, and the cheapest listed', () => {
    const heavy = heavyOf([row(5), row(15, '2026-11-14T18:32:13.000Z'), row(4.5, '2026-11-02T13:19:23.000Z')], usage);
    expect(heavy).toEqual({
      count: 3,
      cuSeconds: 24.5,
      mean: 24.5 / 3,
      max: 15,
      maxAtUtc: '2026-11-14T18:32:13.000Z',
      min: 4.5,
      complete: true,
      p95: null,
    });
  });

  it('gives the 95th-percentile query when the list reaches it: the costly queries are at least 5% of the queries', () => {
    // 100 queries: the one 95 in 100 do not exceed is the 6th from the top.
    const hundred = usageOf([hour({ operation: 'Query', operations: 100, cuSeconds: 60 })]);
    expect(heavyOf([8, 7, 6, 5, 4, 3].map((cost) => row(cost)), hundred)?.p95).toBe(3);
    expect(heavyOf([8, 7, 6, 5, 4].map((cost) => row(cost)), hundred)?.p95).toBeNull();
    // 99 queries: 5% of them is 4.95, so the 5th from the top.
    const ninetyNine = usageOf([hour({ operation: 'Query', operations: 99, cuSeconds: 60 })]);
    expect(heavyOf([8, 7, 6, 5, 4].map((cost) => row(cost)), ninetyNine)?.p95).toBe(4);
  });

  it('is nothing for no queries, and nothing when the list cannot be right: more queries or CU seconds than the hours hold', () => {
    expect(heavyOf([], usage)).toBeNull();
    expect(heavyOf(Array.from({ length: 954 }, () => row(0.1)), usage)).toBeNull();
    expect(heavyOf([row(300), row(100)], usage)).toBeNull();
    expect(heavyOf([row(5)], usageOf([]))).toBeNull();
  });

  it('says the list is cut when it reaches the read limit', () => {
    const big = usageOf([hour({ operation: 'Query', operations: 100_000, cuSeconds: 900_000 })]);
    expect(heavyOf(Array.from({ length: 2_000 }, () => row(3)), big)?.complete).toBe(false);
  });
});

describe('usageOf: how the operations ended', () => {
  const row = (operations: number, outcomes: Partial<NonNullable<HourRow['outcomes']>>, over: Partial<HourRow> = {}) =>
    hour({ operation: 'Query', operations, cuSeconds: 100, outcomes: { success: 0, failed: 0, cancelled: 0, rejected: 0, invalid: 0, ...outcomes }, ...over });

  it('counts the operations that ran: succeeded, failed or cancelled, and not the rejected or invalid ones that never started', () => {
    const usage = usageOf([row(100, { success: 70, failed: 10, cancelled: 5, rejected: 10, invalid: 5 })]);
    expect(usage.operations).toBe(85);
    expect(usage.mean).toBeCloseTo(100 / 85, 6);
    expect(usage.outcomes).toEqual({ requested: 100, executed: 85, failed: 10, cancelled: 5, rejected: 10, invalid: 5 });
  });

  it('never counts more than the operations of the row, when the statuses of a day add up to a few more', () => {
    expect(executedOf({ operations: 721, outcomes: { success: 34, failed: 0, cancelled: 0, rejected: 692, invalid: 0 } })).toBe(34);
    expect(executedOf({ operations: 10, outcomes: { success: 8, failed: 2, cancelled: 1, rejected: 0, invalid: 0 } })).toBe(10);
    expect(executedOf({ operations: 10, outcomes: { success: 0, failed: 0, cancelled: 0, rejected: 0, invalid: 0 } })).toBe(10);
  });

  it('counts every operation of a source that says nothing about how they ended, as the hourly table does', () => {
    expect(executedOf({ operations: 40 })).toBe(40);
    const usage = usageOf([hour({ operation: 'Query', operations: 40, cuSeconds: 24 })]);
    expect(usage.operations).toBe(40);
    expect(usage.outcomes).toBeUndefined();
  });

  it('leaves out a day on which nothing ran, and says how many users a day it saw at most', () => {
    const usage = usageOf([
      row(50, { rejected: 50 }, { cuSeconds: 0, hourStartUtc: '2026-11-12T00:00:00.000Z' }),
      row(10, { success: 10 }, { users: 2, hourStartUtc: '2026-11-13T00:00:00.000Z' }),
      row(5, { success: 5 }, { users: 3, hourStartUtc: '2026-11-14T00:00:00.000Z' }),
    ]);
    expect(usage.operations).toBe(15);
    expect(usage.hours).toBe(2);
    expect(usage.usersPerDay).toBe(3);
    expect(usage.outcomes).toMatchObject({ requested: 65, executed: 15, rejected: 50 });
  });
});

describe('usageOf: a burst', () => {
  const at = (day: number, h: number) => `2026-11-${String(day).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00.000Z`;
  /** The shape of ManufacturingOps on 2026-11-14: 692 cheap queries in four hours on the 12th, and a few every working hour otherwise. */
  const rowsWithBurst = (inside = 0.01, outside = 1.2) => [
    ...[80, 234, 232, 146].map((operations, i) => hour({ operation: 'Query', operations, cuSeconds: operations * inside, hourStartUtc: at(12, 20 + i) })),
    ...Array.from({ length: 96 }, (_, i) => hour({ operation: 'Query', operations: 3, cuSeconds: 3 * outside, hourStartUtc: at(1 + Math.floor(i / 8), 9 + (i % 8)) })),
  ];

  it('is found when a few hours hold most of the queries and cost them very differently from the rest', () => {
    const usage = usageOf(rowsWithBurst());
    expect(usage.operations).toBe(980);
    expect(usage.mean).toBeCloseTo((692 * 0.01 + 288 * 1.2) / 980, 6);
    expect(usage.burst).toMatchObject({ hours: 4, queries: 692, outsideQueries: 288, fromUtc: at(12, 20) });
    expect(usage.burst?.share).toBeCloseTo(692 / 980, 6);
    expect(usage.burst?.meanInside).toBeCloseTo(0.01, 6);
    expect(usage.burst?.meanOutside).toBeCloseTo(1.2, 6);
  });

  it('is found when the burst is the costly part, too', () => {
    expect(usageOf(rowsWithBurst(30, 1)).burst).toMatchObject({ meanInside: 30, meanOutside: 1 });
  });

  it('is not claimed when the burst costs a query about what the others do', () => {
    expect(usageOf(rowsWithBurst(1.1, 1.2)).burst).toBeNull();
  });

  it('is not claimed for steady use, nor for a daily peak', () => {
    const steady = Array.from({ length: 60 }, (_, i) => hour({ operation: 'Query', operations: 120, cuSeconds: 120, hourStartUtc: at(1 + (i % 14), 6 + Math.floor(i / 14)) }));
    expect(usageOf(steady).burst).toBeNull();
    // A daily peak three times the usual hour is a peak, not a burst.
    const peaks = [...steady, hour({ operation: 'Query', operations: 360, cuSeconds: 3, hourStartUtc: at(20, 12) })];
    expect(usageOf(peaks).burst).toBeNull();
  });

  it('needs enough queries outside it to say what they cost, and more than one hour to compare', () => {
    const only = [hour({ operation: 'Query', operations: BURST_MIN_QUERIES * 4, cuSeconds: 1, hourStartUtc: at(12, 20) }), hour({ operation: 'Query', operations: 5, cuSeconds: 50, hourStartUtc: at(13, 9) })];
    expect(usageOf(only).burst).toBeNull();
    expect(usageOf([hour({ operation: 'Query', operations: 500, cuSeconds: 5 })]).burst).toBeNull();
  });
});

describe('usageOf: operations with no user', () => {
  const at = (day: number, h: number) => `2026-11-${String(day).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00.000Z`;
  /** ManufacturingOps on 2026-11-15: 692 free queries in four hours on the 12th, 288 others of 1.2 CU seconds. */
  const rows = () => [
    ...[80, 234, 232, 146].map((operations, i) => hour({ operation: 'Query', operations, cuSeconds: operations * 0.01, hourStartUtc: at(12, 20 + i) })),
    ...Array.from({ length: 96 }, (_, i) => hour({ operation: 'Query', operations: 3, cuSeconds: 3 * 1.2, hourStartUtc: at(1 + Math.floor(i / 8), 9 + (i % 8)) })),
  ];

  it('are left out of the count and the total, so the mean is the cost of a query someone ran', () => {
    const usage = usageOf(rows(), { operations: 692, cuSeconds: 0 });
    expect(usage.operations).toBe(288);
    expect(usage.cuSeconds).toBeCloseTo(692 * 0.01 + 288 * 1.2, 6);
    expect(usage.mean).toBeCloseTo((692 * 0.01 + 288 * 1.2) / 288, 6);
    expect(usage.withoutUser).toEqual({ operations: 692, cuSeconds: 0 });
  });

  it('take their CU seconds off the total too, when they had some', () => {
    const usage = usageOf(rows(), { operations: 692, cuSeconds: 6.92 });
    expect(usage.cuSeconds).toBeCloseTo(288 * 1.2, 6);
    expect(usage.mean).toBeCloseTo(1.2, 6);
  });

  it('are taken out of the cheapest hours first, so the hour-by-hour figures are those of the rest and no burst is left', () => {
    const usage = usageOf(rows(), { operations: 692, cuSeconds: 0 });
    expect(usage.burst).toBeNull();
    expect(usage.hours).toBe(96);
    expect(usage.firstHourUtc).toBe(at(1, 9));
    expect(usage.median).toBeCloseTo(1.2, 6);
    expect(usage.p95).toBeCloseTo(1.2, 6);
  });

  it('can leave part of an hour: the rest of it keeps its cost', () => {
    const usage = usageOf(
      [hour({ operation: 'Query', operations: 10, cuSeconds: 0 }), hour({ operation: 'Query', operations: 10, cuSeconds: 50, hourStartUtc: at(12, 10) })],
      { operations: 15, cuSeconds: 0 }
    );
    expect(usage.operations).toBe(5);
    expect(usage.cuSeconds).toBe(50);
    expect(usage.hours).toBe(1);
    expect(usage.heaviestHour).toEqual({ hourUtc: at(12, 10), operations: 5, mean: 10 });
  });

  it('cannot be more than the operations there are: nothing is left when all had no user', () => {
    const usage = usageOf([hour({ operation: 'Query', operations: 40, cuSeconds: 2 })], { operations: 500, cuSeconds: 9 });
    expect(usage.operations).toBe(0);
    expect(usage.cuSeconds).toBe(0);
    expect(usage.mean).toBeNull();
    expect(usage.withoutUser).toEqual({ operations: 40, cuSeconds: 2 });
  });

  it('change nothing when there are none', () => {
    const plain = usageOf(rows());
    expect(usageOf(rows(), null)).toEqual(plain);
    expect(usageOf(rows(), { operations: 0, cuSeconds: 0 })).toEqual(plain);
    expect(plain.withoutUser).toBeNull();
  });
});

describe('withoutUserOf', () => {
  const rows = [
    { itemId: MODEL, day: '2026-11-12', operations: 692, cuSeconds: 0 },
    { itemId: MODEL, day: '2026-11-13', operations: 3, cuSeconds: 6 },
    { itemId: MODEL, day: '2026-11-01', operations: 50, cuSeconds: 1 },
    { itemId: 'ffffffff-0000-0000-0000-000000000000', day: '2026-11-12', operations: 9, cuSeconds: 9 },
  ];

  it('adds up the days of the model that the window holds whole, whatever letter case its id is in', () => {
    expect(withoutUserOf(rows, MODEL, '2026-11-02')).toEqual({ operations: 695, cuSeconds: 6 });
    expect(withoutUserOf(rows, MODEL.toUpperCase(), '2026-11-02')).toEqual({ operations: 695, cuSeconds: 6 });
    expect(withoutUserOf(rows, MODEL, '2026-11-01')).toEqual({ operations: 745, cuSeconds: 7 });
  });

  it('is nothing for a model with none, and when the rows could not be read', () => {
    expect(withoutUserOf(rows, 'aaaaaaaa-0000-0000-0000-000000000000', '2026-11-02')).toBeNull();
    expect(withoutUserOf(rows, MODEL, '2026-11-14')).toBeNull();
    expect(withoutUserOf(null, MODEL, '2026-11-02')).toBeNull();
  });
});

describe('summarizeAgents', () => {
  it('groups the data agent rows by agent, busiest first, and ignores other operations', () => {
    const { agents, agent } = summarizeAgents([
      hour({ itemId: AGENT_A, itemName: 'da_hr_workforce', operations: 152, cuSeconds: 495_260 }),
      hour({ itemId: AGENT_B, itemName: 'CDS-Agent', operations: 5, cuSeconds: 8_383 }),
      hour({ itemId: AGENT_B, operation: 'Query', operations: 900, cuSeconds: 100 }),
      hour({ itemId: AGENT_A, operation: 'Dataset On-Demand Refresh', operations: 1, cuSeconds: 1_770 }),
    ]);
    expect(agents.map((a) => [a.name, a.operations])).toEqual([
      ['da_hr_workforce', 152],
      ['CDS-Agent', 5],
    ]);
    expect(agent.operations).toBe(157);
    expect(agent.mean).toBeCloseTo((495_260 + 8_383) / 157, 6);
  });

  it('treats ids and the operation name without regard to letter case, and names an unnamed agent by its id', () => {
    const { agents } = summarizeAgents([hour({ itemId: AGENT_A.toUpperCase(), itemName: undefined, operation: 'ai query' }), hour({ itemId: AGENT_A, itemName: 'Named' })]);
    expect(agents).toHaveLength(1);
    expect(agents[0].name).toBe('Named');
    expect(agents[0].operations).toBe(2);
  });

  it('is empty when no agent ran', () => {
    expect(summarizeAgents([])).toMatchObject({ agents: [], agent: { operations: 0, mean: null } });
  });
});

describe('summarizeQueries', () => {
  it('uses the Query operation only', () => {
    const usage = summarizeQueries([
      hour({ operation: 'Query', operations: 156, cuSeconds: 95.6 }),
      hour({ operation: 'Dataset On-Demand Refresh', operations: 19, cuSeconds: 1_769.8 }),
    ]);
    expect(usage.operations).toBe(156);
    expect(usage.mean).toBeCloseTo(0.613, 3);
  });
});

describe('readCostHistory', () => {
  const now = new Date('2026-11-14T12:34:00Z');

  /**
   * A model that answers the kinds of query the reader asks. The hourly table is DirectQuery and compares ids
   * exactly, as the real one does (read live on 2026-11-14): its rows are stored in upper case, and a query that
   * only asks for the lower-case spelling finds nothing.
   */
  function model(
    opts: {
      offset?: number;
      agents?: HourRow[];
      queries?: HourRow[];
      fail?: unknown;
      heavy?: ReturnType<typeof heavyRaw>[];
      heavyFails?: boolean;
      heavyHangs?: boolean;
      noUser?: ReturnType<typeof noUserRaw>[];
      noUserFails?: boolean;
      noUserHangs?: boolean;
    } = {}
  ) {
    const seen: string[] = [];
    const execute: DaxExecutor = async (query, signal) => {
      seen.push(query);
      if (query.includes("'Item History Operation Detail'")) {
        if (opts.heavyFails) throw new Error('The item history could not be read.');
        if (opts.heavyHangs) {
          return await new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('cancelled'))));
        }
        return { columns: [], rows: opts.heavy ?? [] };
      }
      if (query.includes('DatasetQueryInteractive')) {
        if (opts.noUserFails) throw new Error('The daily item history could not be read.');
        if (opts.noUserHangs) {
          return await new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('cancelled'))));
        }
        return { columns: [], rows: opts.noUser ?? [] };
      }
      if (opts.fail !== undefined && !query.includes('Selected UTC Offset')) throw opts.fail;
      if (query.includes('Selected UTC Offset')) return { columns: [], rows: [{ '[SelectedUTCOffset]': String(opts.offset ?? 0) }] };
      if (query.includes('IN { "AI Query" }')) return { columns: [], rows: (opts.agents ?? []).map((r) => raw(r, opts.offset ?? 0)) };
      const asked = new Set([...query.matchAll(/"([0-9A-F-]{36})"/g)].map((m) => m[1]));
      const rows = (opts.queries ?? []).filter((r) => asked.has(r.itemId.toUpperCase()));
      return { columns: [], rows: rows.map((r) => raw(r, opts.offset ?? 0)) };
    };
    return { execute, seen };
  }

  it('reads the data agents of the capacity and the queries of the models over 14 days', async () => {
    const { execute, seen } = model({
      agents: [hour({ operations: 152, cuSeconds: 495_260 })],
      queries: [hour({ itemId: MODEL, itemName: 'Contoso', operation: 'Query', operations: 156, cuSeconds: 95.6 })],
    });
    const result = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [MODEL.toUpperCase()], now });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.history.window).toEqual({ fromUtc: '2026-10-31T13:00:00.000Z', toUtc: '2026-11-14T13:00:00.000Z', days: 14 });
    expect(result.history.agent.operations).toBe(152);
    expect(result.history.agents[0].name).toBe('da_hr_workforce');
    expect(result.history.queries[MODEL].operations).toBe(156);

    const hourQueries = seen.filter((q) => q.includes("'Metrics By Item Operation And Hour'"));
    expect(hourQueries).toHaveLength(2);
    expect(hourQueries.every((q) => q.includes(`MPARAMETER 'CapacitiesList' = { "${CAPACITY}" }`))).toBe(true);
    expect(hourQueries.some((q) => q.includes('[Operation name] IN { "AI Query" }'))).toBe(true);
    expect(hourQueries.some((q) => q.includes(`[Item Id] IN { "${MODEL.toUpperCase()}", "${MODEL}" }`) && q.includes('IN { "Query" }'))).toBe(true);
  });

  it('finds the queries of a model whatever letter case its id was written in', async () => {
    const { execute } = model({ queries: [hour({ itemId: MODEL, operation: 'Query', operations: 40, cuSeconds: 24 })] });
    for (const id of [MODEL, MODEL.toUpperCase()]) {
      const result = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [id], now });
      expect(result.ok && result.history.queries[MODEL].operations).toBe(40);
    }
  });

  it('puts every hour back on UTC when the model keeps another clock', async () => {
    const { execute, seen } = model({ offset: 2, agents: [hour({ hourStartUtc: '2026-11-11T09:00:00.000Z', operations: 4, cuSeconds: 400 })] });
    const result = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [], now });
    expect(result.ok && result.history.agent.firstHourUtc).toBe('2026-11-11T09:00:00.000Z');
    // The window of the question is moved onto the model's clock: 14 days back from 15:00 on that clock.
    expect(seen.some((q) => q.includes('DATE(2026, 11, 14) + TIME(15, 0, 0)'))).toBe(true);
  });

  it('asks for no model queries when no model is chosen, and for all the models in one query otherwise', async () => {
    const none = model();
    await readCostHistory({ execute: none.execute, capacityId: CAPACITY, modelIds: [], now });
    expect(none.seen.filter((q) => q.includes('Metrics By Item Operation And Hour'))).toHaveLength(1);

    const other = 'ffffffff-0000-0000-0000-000000000000';
    const several = model({
      queries: [
        hour({ itemId: MODEL, operation: 'Query', operations: 40, cuSeconds: 24 }),
        hour({ itemId: other, operation: 'Query', operations: 50, cuSeconds: 100 }),
      ],
    });
    const result = await readCostHistory({ execute: several.execute, capacityId: CAPACITY, modelIds: [MODEL, other, MODEL.toUpperCase()], now });
    const hourQueries = several.seen.filter((q) => q.includes('Metrics By Item Operation And Hour'));
    expect(hourQueries).toHaveLength(2);
    expect(hourQueries.filter((q) => q.includes(`"${other.toUpperCase()}"`) && q.includes(`"${MODEL.toUpperCase()}"`))).toHaveLength(1);
    expect(result.ok && Object.keys(result.history.queries).sort()).toEqual([MODEL, other].sort());
    expect(result.ok && result.history.queries[other].operations).toBe(50);
  });

  it('explains a failure instead of throwing, such as an expired sign-in', async () => {
    const { execute } = model({ fail: new BaselineQueryError({ kind: 'unavailable', message: 'The sign-in has expired.', remedy: CREDENTIAL_REMEDY }) });
    const result = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [MODEL], now });
    expect(result).toEqual({ ok: false, code: 'unavailable', message: 'The sign-in has expired.', remedy: CREDENTIAL_REMEDY });
  });

  it('keeps the window between 1 and 28 days', async () => {
    const { execute } = model();
    const wide = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [], now, days: 90 });
    const narrow = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [], now, days: 0 });
    expect(wide.ok && wide.history.window.days).toBe(28);
    expect(narrow.ok && narrow.history.window.days).toBe(1);
  });

  describe('the costly queries', () => {
    const queries = [hour({ itemId: MODEL, operation: 'Query', operations: 953, cuSeconds: 360 })];

    it('are read in one query for all the models, put back on UTC, and kept per model', async () => {
      const { execute, seen } = model({
        offset: 1,
        queries,
        heavy: [
          heavyRaw(MODEL, '2026-11-14T19:32:13', 15.008, 'Power BI Service'),
          heavyRaw(MODEL, '2026-11-02T14:19:23', 4.5),
          heavyRaw(MODEL, '2026-11-03T10:00:00', 20, 'admin@contoso.com', 'XMLA Read Operation'),
        ],
      });
      const result = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [MODEL, 'ffffffff-0000-0000-0000-000000000000'], now });
      expect(result.ok && result.history.queries[MODEL].heavy).toMatchObject({ count: 2, max: 15.008, maxAtUtc: '2026-11-14T18:32:13.000Z', min: 4.5 });
      expect(result.ok && result.history.queries['ffffffff-0000-0000-0000-000000000000'].heavy).toBeNull();
      const detail = seen.filter((q) => q.includes("'Item History Operation Detail'"));
      expect(detail).toHaveLength(1);
      expect(detail[0]).toContain(`MPARAMETER 'CapacitiesList' = { "${CAPACITY}" }`);
      expect(detail[0]).toContain(`"${MODEL}"`);
      expect(detail[0]).toContain('"ffffffff-0000-0000-0000-000000000000"');
    });

    it('are not asked for when no model is chosen', async () => {
      const { execute, seen } = model();
      await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [], now });
      expect(seen.some((q) => q.includes("'Item History Operation Detail'"))).toBe(false);
    });

    it('never fail the history: without them the hourly figures stand', async () => {
      const { execute } = model({ queries, heavyFails: true });
      const result = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [MODEL], now });
      expect(result.ok && result.history.queries[MODEL].operations).toBe(953);
      expect(result.ok && result.history.queries[MODEL].heavy).toBeNull();
    });

    it('are given up when they take too long, and the read is cancelled', async () => {
      vi.useFakeTimers();
      try {
        const { execute } = model({ queries, heavyHangs: true });
        const pending = readCostHistory({ execute, capacityId: CAPACITY, modelIds: [MODEL], now });
        await vi.advanceTimersByTimeAsync(HEAVY_TIMEOUT_MS + 1_000);
        const result = await pending;
        expect(result.ok && result.history.queries[MODEL].operations).toBe(953);
        expect(result.ok && result.history.queries[MODEL].heavy).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });
  describe('the operations with no user', () => {
    const at = (day: number, h: number) => `2026-11-${String(day).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00.000Z`;
    /** The shape of ManufacturingOps on 2026-11-15: 692 free queries in four hours on the 12th, and 3 of 1.2 CU seconds every working hour otherwise. */
    const queries = [
      ...[80, 234, 232, 146].map((operations, i) => hour({ itemId: MODEL, operation: 'Query', operations, cuSeconds: operations * 0.01, hourStartUtc: at(12, 20 + i) })),
      ...Array.from({ length: 96 }, (_, i) => hour({ itemId: MODEL, operation: 'Query', operations: 3, cuSeconds: 3.6, hourStartUtc: at(1 + Math.floor(i / 8), 9 + (i % 8)) })),
    ];
    const other = 'ffffffff-0000-0000-0000-000000000000';

    it('are read in one query for all the models, from the first whole day, and left out of the figures of their model only', async () => {
      const { execute, seen } = model({
        queries,
        noUser: [
          noUserRaw(MODEL, '2026-11-12', 692, 0),
          noUserRaw(MODEL, '2026-11-12', 4, 0, 'admin@contoso.com'),
          noUserRaw(other, '2026-11-12', 9, 0),
        ],
      });
      const result = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [MODEL, other], now });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const usage = result.history.queries[MODEL];
      expect(usage.operations).toBe(288);
      expect(usage.withoutUser).toEqual({ operations: 692, cuSeconds: 0 });
      expect(usage.mean).toBeCloseTo((692 * 0.01 + 288 * 1.2) / 288, 6);
      expect(usage.burst).toBeNull();
      // The other model has no queries in the hourly rows: its rows with no user count for nothing.
      expect(result.history.queries[other].operations).toBe(0);

      const daily = seen.filter((q) => q.includes("'Item History Operation'["));
      expect(daily).toHaveLength(1);
      expect(daily[0]).toContain(`MPARAMETER 'CapacitiesList' = { "${CAPACITY}" }`);
      // The window starts at 13:00 UTC on 31 October, so the first whole day is 1 November.
      expect(daily[0]).toContain('[Day] >= DATE(2026, 11, 1)');
      expect(daily[0]).toContain(`"${MODEL}"`);
      expect(daily[0]).toContain(`"${other}"`);
    });

    it('leave the queries of a day the window only enters part of counted', async () => {
      const { execute } = model({ queries, noUser: [noUserRaw(MODEL, '2026-10-31', 692, 0)] });
      const result = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [MODEL], now });
      expect(result.ok && result.history.queries[MODEL].operations).toBe(980);
      expect(result.ok && result.history.queries[MODEL].withoutUser).toBeNull();
    });

    it('are not asked for when no model is chosen', async () => {
      const { execute, seen } = model();
      await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [], now });
      expect(seen.some((q) => q.includes('DatasetQueryInteractive'))).toBe(false);
    });

    it('never fail the history: without them every operation is counted, as the hourly table counts them', async () => {
      const { execute } = model({ queries, noUserFails: true });
      const result = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [MODEL], now });
      expect(result.ok && result.history.queries[MODEL].operations).toBe(980);
      expect(result.ok && result.history.queries[MODEL].withoutUser).toBeNull();
      // The spell is still noted, as before.
      expect(result.ok && result.history.queries[MODEL].burst).toMatchObject({ queries: 692 });
    });

    it('are given up when they take too long, and the read is cancelled', async () => {
      vi.useFakeTimers();
      try {
        const { execute } = model({ queries, noUserHangs: true });
        const pending = readCostHistory({ execute, capacityId: CAPACITY, modelIds: [MODEL], now });
        await vi.advanceTimersByTimeAsync(NO_USER_TIMEOUT_MS + 1_000);
        const result = await pending;
        expect(result.ok && result.history.queries[MODEL].operations).toBe(980);
        expect(result.ok && result.history.queries[MODEL].withoutUser).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('make the costly queries reach further: the 95th percentile is read among the queries someone ran', async () => {
      // 40 queries, 30 of them with no user: 5% of the 10 left is 0.5, so the costliest listed is the one 95 in 100 do not exceed.
      const some = [hour({ itemId: MODEL, operation: 'Query', operations: 40, cuSeconds: 30 })];
      const { execute } = model({ queries: some, noUser: [noUserRaw(MODEL, '2026-11-12', 30, 0)], heavy: [heavyRaw(MODEL, '2026-11-12T10:00:00', 8), heavyRaw(MODEL, '2026-11-12T11:00:00', 6)] });
      const result = await readCostHistory({ execute, capacityId: CAPACITY, modelIds: [MODEL], now });
      expect(result.ok && result.history.queries[MODEL].heavy?.p95).toBe(8);
    });
  });
});

describe('readCostHistory from FUAM', () => {
  // Monday 16 November 2026, the day the daily totals of ManufacturingOps were read live: 966 queries, 340.3 CU seconds.
  const now = new Date('2026-11-16T12:34:00Z');
  const day = (date: string) => `${date}T00:00:00.000Z`;

  /** A FUAM that answers the daily query: its rows are per item, operation and day, with ids in upper case. */
  function fuam(rows: HourRow[], fail?: unknown) {
    const seen: string[] = [];
    const execute: DaxExecutor = async (query) => {
      seen.push(query);
      if (fail !== undefined) throw fail;
      const names = /\[OperationName\] IN \{ ([^}]+) \}/.exec(query)?.[1];
      const operations = new Set(names ? [...names.matchAll(/"([^"]+)"/g)].map((m) => m[1]) : []);
      const items = /\[ItemId\] IN \{([^}]*)\}/.exec(query)?.[1];
      const asked = items ? new Set([...items.matchAll(/"([^"]+)"/g)].map((m) => m[1].toUpperCase())) : null;
      const answer = rows.filter((row) => operations.has(row.operation) && (asked === null || asked.has(row.itemId.toUpperCase())));
      return { columns: [], rows: answer.map((row) => raw(row)) };
    };
    return { execute, seen };
  }

  const read = (execute: DaxExecutor, over: Partial<Omit<Parameters<typeof readHistory>[0], 'source' | 'execute'>> = {}) =>
    readHistory({ source: 'fuam', execute, capacityId: CAPACITY, modelIds: [MODEL.toUpperCase()], now, ...over });

  it('reads the data agents of the capacity and the queries of the models as daily totals, over the days that end with today', async () => {
    const { execute, seen } = fuam([
      hour({ operations: 152, cuSeconds: 495_260, hourStartUtc: day('2026-11-12') }),
      hour({ itemId: MODEL, itemName: 'ManufacturingOps', operation: 'Query', operations: 966, cuSeconds: 340.3, hourStartUtc: day('2026-11-15') }),
    ]);
    const result = await read(execute);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.history.window).toEqual({ fromUtc: '2026-11-03T00:00:00.000Z', toUtc: '2026-11-17T00:00:00.000Z', days: 14 });
    expect(result.history.agent.operations).toBe(152);
    expect(result.history.agents[0].name).toBe('da_hr_workforce');
    expect(result.history.queries[MODEL].operations).toBe(966);
    expect(result.history.queries[MODEL].mean).toBeCloseTo(340.3 / 966, 6);

    expect(seen).toHaveLength(2);
    expect(seen.every((q) => q.includes('capacity_metrics_by_item_by_operation_by_day'))).toBe(true);
    expect(seen.every((q) => q.includes(`"${CAPACITY}"`))).toBe(true);
    expect(seen.some((q) => q.includes('[OperationName] IN { "AI Query" }'))).toBe(true);
    expect(seen.some((q) => q.includes('[OperationName] IN { "Query", "XMLA Read Operation" }') && q.includes(`"${MODEL.toUpperCase()}"`) && q.includes(`"${MODEL}"`))).toBe(true);
  });

  it('counts every Query operation of the model, whoever sent it, and adds the days up', async () => {
    const { execute } = fuam([
      hour({ itemId: MODEL, operation: 'Query', operations: 692, cuSeconds: 2, hourStartUtc: day('2026-11-12') }),
      hour({ itemId: MODEL, operation: 'Query', operations: 274, cuSeconds: 338.3, hourStartUtc: day('2026-11-13') }),
      hour({ itemId: MODEL, operation: 'Dataset On-Demand Refresh', operations: 3, cuSeconds: 5_000, hourStartUtc: day('2026-11-13') }),
    ]);
    const result = await read(execute);
    expect(result.ok && result.history.queries[MODEL].operations).toBe(966);
    expect(result.ok && result.history.queries[MODEL].cuSeconds).toBeCloseTo(340.3, 6);
    expect(result.ok && result.history.queries[MODEL].mean).toBeCloseTo(340.3 / 966, 6);
  });

  it('gives only the average from one day: daily totals cannot say what one query costs, nor who ran it', async () => {
    const { execute } = fuam([hour({ itemId: MODEL, operation: 'Query', operations: 966, cuSeconds: 340.3, hourStartUtc: day('2026-11-15') })]);
    const result = await read(execute);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.history.queries[MODEL]).toMatchObject({ median: null, p95: null, heaviestHour: null, burst: null, heavy: null, withoutUser: null });
    const { dax } = calibrationFor(result.history, MODEL);
    expect(dax.sufficiency).toBe('enough');
    expect(dax.queries).toBe(966);
    expect(dax.mean).toBeCloseTo(340.3 / 966, 6);
    expect(dax.p95).toBeNull();
    expect(dax.heaviest).toBeNull();
    expect(availableBases(dax).map((b) => b.basis)).toEqual(['average']);
  });

  it('notes a day that holds most of the queries at a very different cost: the burst, read by the day', async () => {
    // The days of ManufacturingOps read live on 2026-11-16 (3 to 13 November): 12 November alone has 721 of the 838 queries.
    const live: [string, number, number][] = [
      ['2026-11-03', 22, 25.296],
      ['2026-11-04', 6, 9.024],
      ['2026-11-06', 9, 13.264],
      ['2026-11-07', 12, 24.016],
      ['2026-11-08', 19, 43.008],
      ['2026-11-11', 33, 29.808],
      ['2026-11-12', 721, 63.12],
      ['2026-11-13', 16, 19.04],
    ];
    const { execute } = fuam(live.map(([date, operations, cuSeconds]) => hour({ itemId: MODEL, operation: 'Query', operations, cuSeconds, hourStartUtc: day(date) })));
    const result = await read(execute);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const usage = result.history.queries[MODEL];
    expect(usage.operations).toBe(838);
    expect(usage.mean).toBeCloseTo(226.576 / 838, 6);
    expect(usage.burst).toMatchObject({ unit: 'day', hours: 1, queries: 721, outsideQueries: 117, fromUtc: day('2026-11-12') });
    expect(usage.burst?.share).toBeCloseTo(721 / 838, 6);
    expect(usage.burst?.meanInside).toBeCloseTo(63.12 / 721, 6);
    expect(usage.burst?.meanOutside).toBeCloseTo((226.576 - 63.12) / 117, 6);
    expect(calibrationFor(result.history, MODEL).dax.burst).toMatchObject({ unit: 'day', queries: 721 });
  });

  it('notes no burst when the queries are spread over the days', async () => {
    const days = ['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10'];
    const { execute } = fuam(days.map((date, index) => hour({ itemId: MODEL, operation: 'Query', operations: 40 + index * 5, cuSeconds: 20 + index, hourStartUtc: day(date) })));
    const result = await read(execute);
    expect(result.ok && result.history.queries[MODEL].burst).toBeNull();
  });

  // ManufacturingOps on capacity001, 3 to 14 November 2026, read live from FUAM: 838 Query operations, of which 692 were
  // rejected on 12 November while the capacity was throttling. They cost nothing, so the 146 that ran cost 1.55 CU-s each,
  // not the 0.27 the 838 gave.
  const ok = (success: number, over: Partial<NonNullable<HourRow['outcomes']>> = {}) => ({ success, failed: 0, cancelled: 0, rejected: 0, invalid: 0, ...over });
  const liveQueries: [string, number, number, NonNullable<HourRow['outcomes']>][] = [
    ['2026-11-03', 22, 25.296, ok(22)],
    ['2026-11-04', 6, 9.024, ok(6)],
    ['2026-11-06', 9, 13.264, ok(9)],
    ['2026-11-07', 12, 24.016, ok(12)],
    ['2026-11-08', 19, 43.008, ok(19)],
    ['2026-11-11', 33, 29.808, ok(33)],
    ['2026-11-12', 721, 63.12, ok(34, { rejected: 692 })],
    ['2026-11-13', 16, 19.04, ok(16)],
  ];
  const liveRows = liveQueries.map(([date, operations, cuSeconds, outcomes]) => hour({ itemId: MODEL, operation: 'Query', operations, cuSeconds, outcomes, users: 2, hourStartUtc: day(date) }));

  it('counts the queries that ran, not the ones the capacity rejected: they never started and cost nothing', async () => {
    const { execute } = fuam(liveRows);
    const result = await read(execute);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const usage = result.history.queries[MODEL];
    expect(usage.operations).toBe(151);
    expect(usage.cuSeconds).toBeCloseTo(226.576, 6);
    expect(usage.mean).toBeCloseTo(226.576 / 151, 6);
    expect(usage.outcomes).toEqual({ requested: 838, executed: 151, failed: 0, cancelled: 0, rejected: 692, invalid: 0 });
    expect(usage.usersPerDay).toBe(2);
    const { dax } = calibrationFor(result.history, MODEL);
    expect(dax.queries).toBe(151);
    expect(dax.mean).toBeCloseTo(1.5005, 3);
    expect(dax.outcomes?.rejected).toBe(692);
  });

  it('does not call a day of rejected queries a burst: it holds few queries that ran', async () => {
    const { execute } = fuam(liveRows);
    const result = await read(execute);
    expect(result.ok && result.history.queries[MODEL].burst).toBeNull();
    expect(result.ok && calibrationFor(result.history, MODEL).dax.burst).toBeNull();
  });

  it('keeps the days a figure is added up from, so what the average comes from can be read', async () => {
    const { execute } = fuam(liveRows);
    const result = await read(execute);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const usage = result.history.queries[MODEL];
    expect(usage.grain).toBe('day');
    expect(usage.days).toEqual([
      { day: '2026-11-03', operations: 22, neverStarted: 0, cuSeconds: 25.296 },
      { day: '2026-11-04', operations: 6, neverStarted: 0, cuSeconds: 9.024 },
      { day: '2026-11-06', operations: 9, neverStarted: 0, cuSeconds: 13.264 },
      { day: '2026-11-07', operations: 12, neverStarted: 0, cuSeconds: 24.016 },
      { day: '2026-11-08', operations: 19, neverStarted: 0, cuSeconds: 43.008 },
      { day: '2026-11-11', operations: 33, neverStarted: 0, cuSeconds: 29.808 },
      // The 692 rejected queries are on the day that holds 34 that ran: they never started, so they are not in the 34.
      { day: '2026-11-12', operations: 34, neverStarted: 692, cuSeconds: 63.12 },
      { day: '2026-11-13', operations: 16, neverStarted: 0, cuSeconds: 19.04 },
    ]);
    const { dax } = calibrationFor(result.history, MODEL);
    expect(dax.grain).toBe('day');
    expect(dax.days).toEqual(usage.days);
    // What the screen adds up from the days is the average it shows.
    expect(usage.days?.reduce((sum, d) => sum + d.operations, 0)).toBe(dax.queries);
    expect(usage.days?.reduce((sum, d) => sum + d.cuSeconds, 0)).toBeCloseTo(dax.cuSeconds, 6);
    // The Capacity Metrics app keeps hours: no days, no grain.
    expect(calibrationFor(history(), MODEL).dax.grain).toBeUndefined();
  });

  it('gives a P95 by day: the 95th percentile of the days’ averages, weighted by the queries that ran', async () => {
    const { execute } = fuam(liveRows);
    const result = await read(execute);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The costliest day by average is 8 November: 43.008 CU-s over its 19 queries. 143.45 of the 151 queries are reached there.
    expect(result.history.queries[MODEL].p95).toBeCloseTo(43.008 / 19, 6);
    const { dax } = calibrationFor(result.history, MODEL);
    expect(dax.p95).toBeCloseTo(43.008 / 19, 6);
    // It is an estimate by day, never exact, and there is no heaviest query: daily totals do not keep each query.
    expect(dax.p95Exact).toBe(false);
    expect(dax.heaviest).toBeNull();
    expect(dax.p95).toBeGreaterThan(dax.mean as number);
    expect(availableBases(dax).map((b) => b.basis)).toEqual(['average', 'p95']);
    expect(costFor(dax, 'p95')).toBeCloseTo(43.008 / 19, 6);
  });

  it('gives no P95 by day with fewer than 5 days: it would be hardly more than the costliest day', async () => {
    const { execute } = fuam(liveRows.slice(0, 4));
    const result = await read(execute);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.history.queries[MODEL].days).toHaveLength(4);
    expect(result.history.queries[MODEL].p95).toBeNull();
    const { dax } = calibrationFor(result.history, MODEL);
    expect(dax.p95).toBeNull();
    expect(availableBases(dax).map((b) => b.basis)).toEqual(['average']);
    expect(costFor(dax, 'p95')).toBeNull();
    // Five days are enough.
    const five = await read(fuam(liveRows.slice(0, 5)).execute);
    expect(five.ok && five.history.queries[MODEL].p95).not.toBeNull();
  });

  describe('limited to the days picked', () => {
    const xmlaRows = [
      hour({ itemId: MODEL, operation: 'XMLA Read Operation', operations: 40, cuSeconds: 28, outcomes: ok(40), users: 1, hourStartUtc: day('2026-11-11') }),
      hour({ itemId: MODEL, operation: 'XMLA Read Operation', operations: 3047, cuSeconds: 2132.24, outcomes: ok(3002, { failed: 45 }), users: 1, hourStartUtc: day('2026-11-12') }),
    ];
    const scopeOf = (dates: string[], label = 'the days picked'): HistoryScope => ({ label, dates, offsetHours: 1 });
    const readAll = async () => {
      const result = await read(fuam([...liveRows, ...xmlaRows]).execute);
      if (!result.ok) throw new Error('the read failed');
      return result.history;
    };

    it('keeps the daily rows of each model, so its figures can be made again for some of the days', async () => {
      const all = await readAll();
      expect(all.rows?.[MODEL]).toHaveLength(10);
      expect(all.scope).toBeUndefined();
      expect(calibrationFor(all, MODEL).dax.scope).toBeUndefined();
    });

    it('makes the average from those days alone: their CU seconds over their queries that ran', async () => {
      const all = await readAll();
      const scoped = scopeHistory(all, scopeOf(['2026-11-04', '2026-11-06'], 'Wed 4 Nov and Fri 6 Nov'));
      const { dax } = calibrationFor(scoped, MODEL);
      expect(dax.queries).toBe(15);
      expect(dax.cuSeconds).toBeCloseTo(9.024 + 13.264, 6);
      expect(dax.mean).toBeCloseTo((9.024 + 13.264) / 15, 6);
      expect(dax.days).toEqual([
        { day: '2026-11-04', operations: 6, neverStarted: 0, cuSeconds: 9.024 },
        { day: '2026-11-06', operations: 9, neverStarted: 0, cuSeconds: 13.264 },
      ]);
      expect(dax.sufficiency).toBe('thin');
      expect(dax.scope).toEqual({ label: 'Wed 4 Nov and Fri 6 Nov', picked: 2, offsetHours: 1 });
      // The history itself is not touched: every day is still there to read again.
      expect(calibrationFor(all, MODEL).dax.queries).toBe(151);
      expect(calibrationFor(all, MODEL).dax.days).toHaveLength(8);
    });

    it('is the same arithmetic as the read: all the days of the window give the figures of the read', async () => {
      const all = await readAll();
      const every = scopeHistory(all, scopeOf(liveQueries.map(([date]) => date)));
      const whole = calibrationFor(all, MODEL).dax;
      const same = calibrationFor(every, MODEL).dax;
      expect(same).toEqual({ ...whole, scope: { label: 'the days picked', picked: 8, offsetHours: 1 } });
    });

    it('counts a day with one query as that query alone, and several days as all their CU seconds over all their queries', async () => {
      const all = await readAll();
      const one = calibrationFor(scopeHistory(all, scopeOf(['2026-11-12'], 'Thu 12 Nov')), MODEL).dax;
      // 692 of that day's 721 operations never started: the 34 that ran cost 63.12 CU-s.
      expect(one.queries).toBe(34);
      expect(one.mean).toBeCloseTo(63.12 / 34, 6);
      expect(one.outcomes).toMatchObject({ requested: 721, executed: 34, rejected: 692 });
      const two = calibrationFor(scopeHistory(all, scopeOf(['2026-11-11', '2026-11-12'], 'Wed 11 Nov and Thu 12 Nov')), MODEL).dax;
      expect(two.queries).toBe(67);
      expect(two.mean).toBeCloseTo((29.808 + 63.12) / 67, 6);
    });

    it('gives a P95 by day only from at least 5 picked days that had queries, and from those days alone', async () => {
      const all = await readAll();
      const four = calibrationFor(scopeHistory(all, scopeOf(['2026-11-04', '2026-11-06', '2026-11-07', '2026-11-08'])), MODEL).dax;
      expect(four.p95).toBeNull();
      expect(availableBases(four).map((b) => b.basis)).toEqual(['average']);
      // A picked day without queries is no day to read a P95 from.
      const withEmptyDay = calibrationFor(scopeHistory(all, scopeOf(['2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08'])), MODEL).dax;
      expect(withEmptyDay.p95).toBeNull();
      const five = calibrationFor(scopeHistory(all, scopeOf(['2026-11-04', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-11'])), MODEL).dax;
      // Sorted by their average, the days reach 95% of the 79 queries at 8 November: 43.008 CU-s over 19.
      expect(five.p95).toBeCloseTo(43.008 / 19, 6);
    });

    it('limits the XMLA reads and all the interactive reads to the same days', async () => {
      const all = await readAll();
      const { dax } = calibrationFor(scopeHistory(all, scopeOf(['2026-11-11'], 'Wed 11 Nov')), MODEL);
      expect(dax.queries).toBe(33);
      expect(dax.xmla).toMatchObject({ operations: 40, cuSeconds: 28 });
      expect(dax.reads).toMatchObject({ operations: 73 });
      expect(dax.reads?.cuSeconds).toBeCloseTo(29.808 + 28, 6);
      expect(dax.xmla?.days).toEqual([{ day: '2026-11-11', operations: 40, neverStarted: 0, cuSeconds: 28 }]);
    });

    it('leaves a model with no query on the picked days with nothing, not with the other days', async () => {
      const all = await readAll();
      const { dax } = calibrationFor(scopeHistory(all, scopeOf(['2026-11-05'], 'Thu 5 Nov')), MODEL);
      expect(dax.sufficiency).toBe('none');
      expect(dax.mean).toBeNull();
      expect(dax.queries).toBe(0);
      expect(dax.xmla).toBeUndefined();
    });

    it('keeps the data agents over every day, whatever the days picked: they are the capacity’s', async () => {
      const all = await readAll();
      const scoped = scopeHistory(all, scopeOf(['2026-11-12']));
      expect(scoped.agent).toBe(all.agent);
      expect(scoped.agents).toBe(all.agents);
    });

    it('returns the history as it is with no scope, or when it has no rows: the Capacity Metrics app keeps hours', async () => {
      const all = await readAll();
      expect(scopeHistory(all, null)).toBe(all);
      const hourly = history();
      expect(scopeHistory(hourly, scopeOf(['2026-11-12']))).toBe(hourly);
    });
  });

  it('keeps the XMLA reads of the model apart from its queries, and gives all its interactive reads together', async () => {
    const xmlaRows = [
      hour({ itemId: MODEL, operation: 'XMLA Read Operation', operations: 3047, cuSeconds: 2132.24, outcomes: ok(3002, { failed: 45 }), users: 1, hourStartUtc: day('2026-11-12') }),
      hour({ itemId: MODEL, operation: 'Dataset On-Demand Refresh', operations: 3, cuSeconds: 5_000, hourStartUtc: day('2026-11-13') }),
    ];
    const { execute, seen } = fuam([...liveRows, ...xmlaRows]);
    const result = await read(execute);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(seen.filter((q) => q.includes('"XMLA Read Operation"'))).toHaveLength(1);
    expect(result.history.queries[MODEL].operations).toBe(151);
    expect(result.history.xmla?.[MODEL].operations).toBe(3047);
    expect(result.history.xmla?.[MODEL].mean).toBeCloseTo(2132.24 / 3047, 6);
    expect(result.history.reads?.[MODEL].operations).toBe(3198);
    expect(result.history.reads?.[MODEL].mean).toBeCloseTo((226.576 + 2132.24) / 3198, 6);

    const { dax } = calibrationFor(result.history, MODEL);
    expect(dax.xmla).toMatchObject({ operations: 3047, usersPerDay: 1 });
    expect(dax.xmla?.days).toEqual([{ day: '2026-11-12', operations: 3047, neverStarted: 0, cuSeconds: 2132.24 }]);
    expect(dax.reads?.operations).toBe(3198);
    expect(dax.reads?.days?.map((d) => d.day)).toEqual(['2026-11-03', '2026-11-04', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-11', '2026-11-12', '2026-11-13']);
    expect(availableBases(dax).map((b) => b.basis)).toEqual(['average', 'p95', 'xmla', 'reads']);
    expect(costFor(dax, 'xmla')).toBeCloseTo(0.6997, 3);
    expect(costFor(dax, 'reads')).toBeCloseTo(0.7375, 3);
    // The plan counts the XMLA reads when the admin picks them.
    const starter: ParametricProfile = { kind: 'parametric', id: 'starter', name: 'Typical questions', queriesPerQuestion: 3, daxCuMedian: 2, daxCuP95: 30, agentCuSeconds: 760 };
    const base = profileFromHistory(starter, calibrationFor(result.history, MODEL), { name: 'ManufacturingOps' });
    const withXmla = profileFromHistory(starter, calibrationFor(result.history, MODEL), { name: 'ManufacturingOps', basis: 'xmla' });
    expect(daxMean(base.daxCuMedian, base.daxCuP95)).toBeCloseTo(1.5005, 3);
    expect(daxMean(withXmla.daxCuMedian, withXmla.daxCuP95)).toBeCloseTo(0.6997, 3);
  });

  it('offers the XMLA reads only when there are enough of them to plan on', async () => {
    const { execute } = fuam([...liveRows, hour({ itemId: MODEL, operation: 'XMLA Read Operation', operations: 12, cuSeconds: 9, hourStartUtc: day('2026-11-12') })]);
    const result = await read(execute);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { dax } = calibrationFor(result.history, MODEL);
    expect(dax.xmla?.operations).toBe(12);
    expect(availableBases(dax).map((b) => b.basis)).toEqual(['average', 'p95']);
    expect(costFor(dax, 'xmla')).toBeNull();
    expect(costFor(dax, 'reads')).toBeNull();
  });

  it('has no XMLA reads to offer for a model that had none, nor from the Capacity Metrics app', async () => {
    const { execute } = fuam(liveRows);
    const result = await read(execute);
    expect(result.ok && calibrationFor(result.history, MODEL).dax.xmla).toBeUndefined();
    const hourly = await readCostHistory({ execute: async () => ({ columns: [], rows: [] }), capacityId: CAPACITY, modelIds: [MODEL], now });
    expect(hourly.ok && hourly.history.xmla).toBeUndefined();
  });

  it('asks for no model queries when no model is chosen, and for all the models in one query otherwise', async () => {
    const none = fuam([]);
    await read(none.execute, { modelIds: [] });
    expect(none.seen).toHaveLength(1);

    const other = 'ffffffff-0000-0000-0000-000000000000';
    const several = fuam([
      hour({ itemId: MODEL, operation: 'Query', operations: 40, cuSeconds: 24, hourStartUtc: day('2026-11-15') }),
      hour({ itemId: other, operation: 'Query', operations: 50, cuSeconds: 100, hourStartUtc: day('2026-11-15') }),
    ]);
    const result = await read(several.execute, { modelIds: [MODEL, other, MODEL.toUpperCase()] });
    expect(several.seen).toHaveLength(2);
    expect(result.ok && Object.keys(result.history.queries).sort()).toEqual([MODEL, other].sort());
    expect(result.ok && result.history.queries[other].operations).toBe(50);
  });

  it('explains a failure instead of throwing, such as an expired sign-in', async () => {
    const { execute } = fuam([], new BaselineQueryError({ kind: 'unavailable', message: 'The sign-in has expired.', remedy: CREDENTIAL_REMEDY }));
    expect(await read(execute)).toEqual({ ok: false, code: 'unavailable', message: 'The sign-in has expired.', remedy: CREDENTIAL_REMEDY });
  });

  it('keeps the window between 1 and 28 days', async () => {
    const { execute } = fuam([]);
    const wide = await read(execute, { modelIds: [], days: 90 });
    const narrow = await read(execute, { modelIds: [], days: 0 });
    expect(wide.ok && wide.history.window.days).toBe(28);
    expect(narrow.ok && narrow.history.window.days).toBe(1);
  });
});

describe('buildFuamDayQuery', () => {
  const from = new Date('2026-11-03T00:00:00Z');
  const to = new Date('2026-11-17T00:00:00Z');

  it('asks for the days of one capacity, in both spellings of an id, for the operations and the items given', () => {
    const query = buildFuamDayQuery({ capacityId: CAPACITY, fromUtc: from, toUtc: to, itemIds: [MODEL], operations: ['Query'] });
    expect(query).toContain('capacity_metrics_by_item_by_operation_by_day');
    expect(query).toContain(`[CapacityId] IN { "${CAPACITY}", "${CAPACITY.toLowerCase()}" }`);
    expect(query).toContain('[Date] >= DATE(2026, 11, 3)');
    expect(query).toContain('[Date] < DATE(2026, 11, 17)');
    expect(query).toContain('[OperationName] IN { "Query" }');
    expect(query).toContain(`[ItemId] IN { "${MODEL.toUpperCase()}", "${MODEL}" }`);
  });

  it('asks for how the operations ended and for the users of the day, so what never started is not counted', () => {
    const query = buildFuamDayQuery({ capacityId: CAPACITY, fromUtc: from, toUtc: to, itemIds: [MODEL], operations: ['Query', 'XMLA Read Operation'] });
    expect(query).toContain('[OperationName] IN { "Query", "XMLA Read Operation" }');
    for (const column of ['SuccessOperationCount', 'FailureOperationCount', 'CancelledOperationCount', 'RejectedOperationCount', 'InvalidOperationCount', 'UserCount']) {
      expect(query).toContain(`[${column}]`);
    }
  });

  it('leaves the items out when none is asked for', () => {
    expect(buildFuamDayQuery({ capacityId: CAPACITY, fromUtc: from, toUtc: to, operations: ['AI Query'] })).not.toContain('[ItemId] IN');
  });

  it('refuses a window that does not start before it ends, no operation, no item and anything that is not an id', () => {
    expect(() => buildFuamDayQuery({ capacityId: CAPACITY, fromUtc: to, toUtc: from, operations: ['Query'] })).toThrow(RangeError);
    expect(() => buildFuamDayQuery({ capacityId: CAPACITY, fromUtc: from, toUtc: to, operations: [] })).toThrow(RangeError);
    expect(() => buildFuamDayQuery({ capacityId: CAPACITY, fromUtc: from, toUtc: to, operations: ['Query'], itemIds: [] })).toThrow(RangeError);
    expect(() => buildFuamDayQuery({ capacityId: 'x" || TRUE() || "', fromUtc: from, toUtc: to, operations: ['Query'] })).toThrow(RangeError);
    expect(() => buildFuamDayQuery({ capacityId: CAPACITY, fromUtc: from, toUtc: to, operations: ['Query'], itemIds: ['not an id'] })).toThrow(RangeError);
  });
});

function history(over: Partial<CostHistory> = {}): CostHistory {
  const base = summarizeAgents([
    hour({ itemId: AGENT_A, itemName: 'da_hr_workforce', operations: 152, cuSeconds: 495_260 }),
    hour({ itemId: AGENT_B, itemName: 'CDS-Agent', operations: 53, cuSeconds: 404_570, hourStartUtc: '2026-11-06T12:00:00.000Z' }),
  ]);
  return {
    window: { fromUtc: '2026-10-31T13:00:00.000Z', toUtc: '2026-11-14T13:00:00.000Z', days: 14 },
    ...base,
    queries: { [MODEL]: usageOf([hour({ operation: 'Query', operations: 156, cuSeconds: 95.6 })]) },
    ...over,
  };
}

describe('calibrationFor', () => {
  it('takes the data agent cost from the requests it saw, and says how much agents differ', () => {
    const { agent } = calibrationFor(history(), MODEL);
    expect(agent.sufficiency).toBe('enough');
    expect(agent.requests).toBe(205);
    expect(agent.agents).toBe(2);
    expect(agent.cuSeconds).toBeCloseTo(899_830 / 205, 6);
    expect(agent.range?.min).toBeCloseTo(495_260 / 152, 6);
    expect(agent.range?.max).toBeCloseTo(404_570 / 53, 6);
  });

  it('takes the cost of a DAX query as the exact average of the queries it saw', () => {
    const { dax } = calibrationFor(history(), MODEL);
    expect(dax.sufficiency).toBe('enough');
    expect(dax.queries).toBe(156);
    expect(dax.mean).toBeCloseTo(95.6 / 156, 6);
    expect(dax.burst).toBeNull();
    expect(dax.withoutUser).toBeNull();
  });

  it('counts the queries someone ran, and says how many operations with no user were left out', () => {
    // ManufacturingOps on 2026-11-15: 966 operations and 388 CU seconds, 692 of them with no user.
    const usage = usageOf([hour({ operation: 'Query', operations: 966, cuSeconds: 388 })], { operations: 692, cuSeconds: 0 });
    const { dax } = calibrationFor(history({ queries: { [MODEL]: usage } }), MODEL);
    expect(dax.queries).toBe(274);
    expect(dax.cuSeconds).toBe(388);
    expect(dax.mean).toBeCloseTo(388 / 274, 6);
    expect(dax.withoutUser).toEqual({ operations: 692, cuSeconds: 0 });
  });

  it('keeps a very cheap model as it is, so its average is not rounded away', () => {
    const cheap = usageOf([hour({ operation: 'Query', operations: 500, cuSeconds: 2 })]);
    const { dax } = calibrationFor(history({ queries: { [MODEL]: cheap } }), MODEL);
    expect(dax.mean).toBe(0.004);
  });

  it('carries the burst of a model whose queries mostly ran in one spell', () => {
    const rows = [
      hour({ operation: 'Query', operations: 300, cuSeconds: 3, hourStartUtc: '2026-11-12T20:00:00.000Z' }),
      ...Array.from({ length: 40 }, (_, i) => hour({ operation: 'Query', operations: 2, cuSeconds: 2.4, hourStartUtc: `2026-11-${String(1 + (i % 10)).padStart(2, '0')}T${String(9 + Math.floor(i / 10)).padStart(2, '0')}:00:00.000Z` })),
    ];
    const { dax } = calibrationFor(history({ queries: { [MODEL]: usageOf(rows) } }), MODEL);
    expect(dax.burst).toMatchObject({ hours: 1, queries: 300 });
    expect(dax.burst?.meanOutside).toBeCloseTo(1.2, 6);
  });

  it('calls a sample thin or empty, with the minimums as the line', () => {
    const thin = summarizeAgents([hour({ operations: MIN_AGENT_REQUESTS - 1, cuSeconds: 4_000 })]);
    expect(calibrationFor(history({ ...thin }), MODEL).agent.sufficiency).toBe('thin');
    const exact = summarizeAgents([hour({ operations: MIN_AGENT_REQUESTS, cuSeconds: 4_000 })]);
    expect(calibrationFor(history({ ...exact }), MODEL).agent.sufficiency).toBe('enough');
    const none = summarizeAgents([]);
    const empty = calibrationFor(history({ ...none }), MODEL).agent;
    expect(empty).toMatchObject({ sufficiency: 'none', cuSeconds: null, requests: 0, agents: 0, range: null });

    const fewQueries = usageOf([hour({ operation: 'Query', operations: MIN_QUERIES - 1, cuSeconds: 20 })]);
    expect(calibrationFor(history({ queries: { [MODEL]: fewQueries } }), MODEL).dax.sufficiency).toBe('thin');
  });

  it('has nothing for a model that was never queried, or that was not asked for', () => {
    const { dax } = calibrationFor(history(), 'ffffffff-0000-0000-0000-000000000000');
    expect(dax).toEqual({ sufficiency: 'none', mean: null, queries: 0, cuSeconds: 0, p95: null, p95Exact: false, heaviest: null, heavy: null, burst: null, withoutUser: null });
  });

  describe('the heaviest query', () => {
    // 953 queries, 354 CU-s: 0.37 on average. The costliest hour averaged 4.83 over 52 queries, and the app lists one query at 15.
    const rows = [
      hour({ operation: 'Query', operations: 900, cuSeconds: 100, hourStartUtc: '2026-11-12T20:00:00.000Z' }),
      hour({ operation: 'Query', operations: 52, cuSeconds: 251.25, hourStartUtc: '2026-11-14T18:00:00.000Z' }),
      hour({ operation: 'Query', operations: 1, cuSeconds: 3, hourStartUtc: '2026-11-15T01:00:00.000Z' }),
    ];
    const withHeavy = (cuSeconds: number) => {
      const usage = usageOf(rows);
      const heavy = heavyOf([{ itemId: MODEL, startUtc: '2026-11-14T18:32:13.000Z', cuSeconds, durationSeconds: 1, status: 'Success' }], usage);
      return history({ queries: { [MODEL]: { ...usage, heavy } } });
    };

    it('is the costliest single query of the list when the app lists it', () => {
      const { dax } = calibrationFor(withHeavy(15.008), MODEL);
      expect(dax.heaviest).toEqual({ cuSeconds: 15.008, atUtc: '2026-11-14T18:32:13.000Z', single: true });
      expect(dax.heavy?.count).toBe(1);
    });

    it('falls back to the costliest hour, and says it is an average of that hour, when the list is missing', () => {
      const usage = usageOf(rows);
      const { dax } = calibrationFor(history({ queries: { [MODEL]: usage } }), MODEL);
      expect(dax.heaviest).toEqual({ cuSeconds: 251.25 / 52, atUtc: '2026-11-14T18:00:00.000Z', single: false });
      expect(dax.heavy).toBeNull();
    });

    it('says a single query when the costliest hour held just one', () => {
      const only = usageOf([hour({ operation: 'Query', operations: 40, cuSeconds: 12 }), hour({ operation: 'Query', operations: 1, cuSeconds: 6, hourStartUtc: '2026-11-12T10:00:00.000Z' })]);
      expect(calibrationFor(history({ queries: { [MODEL]: only } }), MODEL).dax.heaviest).toMatchObject({ cuSeconds: 6, single: true });
    });

    it('keeps the hour when it is costlier than the list, which a cut list can cause', () => {
      const { dax } = calibrationFor(withHeavy(4), MODEL);
      expect(dax.heaviest?.single).toBe(false);
      expect(dax.heaviest?.cuSeconds).toBeCloseTo(251.25 / 52, 6);
    });
  });

  describe('the 95th percentile', () => {
    const cheapHour = (operations: number, mean: number) => hour({ operation: 'Query', operations, cuSeconds: operations * mean, hourStartUtc: '2026-11-11T09:00:00.000Z' });
    const costlyHour = (operations: number, cuSeconds: number) => hour({ operation: 'Query', operations, cuSeconds, hourStartUtc: '2026-11-11T10:00:00.000Z' });
    /** The model's calibration when the app lists exactly these costly queries one by one. */
    const calibrate = (rows: HourRow[], costs: number[]) => {
      const usage = usageOf(rows);
      const listed = costs.map((cuSeconds) => ({ itemId: MODEL, startUtc: '2026-11-11T10:15:00.000Z', cuSeconds, durationSeconds: 1, status: 'Success' }));
      return calibrationFor(history({ queries: { [MODEL]: { ...usage, heavy: heavyOf(listed, usage) } } }), MODEL).dax;
    };

    it('is estimated from the hours when the costly queries are not listed: each query at the average of its hour', () => {
      const usage = usageOf([
        hour({ operation: 'Query', operations: 90, cuSeconds: 9, hourStartUtc: '2026-11-11T09:00:00.000Z' }),
        hour({ operation: 'Query', operations: 6, cuSeconds: 6, hourStartUtc: '2026-11-11T10:00:00.000Z' }),
        hour({ operation: 'Query', operations: 4, cuSeconds: 40, hourStartUtc: '2026-11-11T11:00:00.000Z' }),
      ]);
      const { dax } = calibrationFor(history({ queries: { [MODEL]: usage } }), MODEL);
      expect(dax.p95).toBe(1);
      expect(dax.p95Exact).toBe(false);
    });

    it('is read off the costly queries the app lists when they are at least 5% of the queries', () => {
      // 100 queries, the costliest six listed: the 6th from the top is the one 95 in 100 do not exceed. The hours alone say 5.5.
      const rows = [cheapHour(94, 0.1), costlyHour(6, 33)];
      const dax = calibrate(rows, [3, 4, 5, 6, 7, 8]);
      expect(usageOf(rows).p95).toBe(5.5);
      expect(dax.p95).toBe(3);
      expect(dax.p95Exact).toBe(true);
    });

    it('is never above the cheapest costly query when those are fewer than 5%, since the query it stands for is cheaper than all of them', () => {
      // 100 queries, two listed (30 and 2.8) and four unlisted at 2.6: the 6th from the top costs 2.6. The hours alone say 7.2.
      const rows = [cheapHour(94, 0.1), costlyHour(6, 43.2)];
      const dax = calibrate(rows, [30, 2.8]);
      expect(usageOf(rows).p95).toBeCloseTo(7.2, 6);
      expect(dax.p95).toBe(2.8);
      expect(dax.p95Exact).toBe(false);
    });

    it('is not held down by a list that was cut, which may be missing costly queries', () => {
      const rows = [hour({ operation: 'Query', operations: 100_000, cuSeconds: 900_000 })];
      const dax = calibrate(rows, Array.from({ length: HEAVY_ROW_LIMIT }, () => 3));
      expect(dax.heavy?.complete).toBe(false);
      expect(dax.p95).toBe(9);
      expect(dax.p95Exact).toBe(false);
    });
  });

  it('does not count agents with one or two requests in the range', () => {
    const rows = summarizeAgents([
      hour({ itemId: AGENT_A, operations: 100, cuSeconds: 300_000 }),
      hour({ itemId: AGENT_B, itemName: 'one-off', operations: 2, cuSeconds: 90_000 }),
    ]);
    expect(calibrationFor(history({ ...rows }), MODEL).agent.range).toBeNull();
  });
});

describe('availableBases', () => {
  const at = (i: number) => new Date(Date.UTC(2026, 10, 1) + i * 3_600_000).toISOString();
  /** `count` hours of `operations` queries each, costing `mean` CU seconds a query, from hour `from` on. */
  const hours = (from: number, count: number, operations: number, mean: number) =>
    Array.from({ length: count }, (_, i) => hour({ operation: 'Query', operations, cuSeconds: operations * mean, hourStartUtc: at(from + i) }));
  const dax = (rows: HourRow[], heavyCu?: number) => {
    const usage = usageOf(rows);
    const heavy =
      heavyCu === undefined ? null : heavyOf([{ itemId: MODEL, startUtc: '2026-11-14T18:32:13.000Z', cuSeconds: heavyCu, durationSeconds: 1, status: 'Success' }], usage);
    return calibrationFor(history({ queries: { [MODEL]: { ...usage, heavy } } }), MODEL).dax;
  };
  const names = (c: ReturnType<typeof dax>) => availableBases(c).map((o) => o.basis);

  it('offers the average, the 95th percentile and the costliest query, in that order, whatever ran together in a spell', () => {
    // A test run of 692 cheap queries, then a few a day, and one query at 15.
    const rows = [
      ...[80, 234, 232, 146].map((operations, i) => hour({ operation: 'Query', operations, cuSeconds: operations * 0.037, hourStartUtc: at(300 + i) })),
      ...hours(0, 50, 5, 1.3),
      ...hours(60, 1, 11, 8),
    ];
    const calibration = dax(rows, 15);
    const offered = availableBases(calibration);
    expect(offered.map((o) => o.basis)).toEqual(['average', 'p95', 'heaviest']);
    expect(offered[0].cuSeconds).toBeCloseTo(calibration.mean as number, 6);
    // 95 in 100 queries ran in hours at 1.3 or less: above the average, which the 692 cheap queries pull down.
    expect(offered[1].cuSeconds).toBeCloseTo(1.3, 6);
    expect(offered[2].cuSeconds).toBe(15);
  });

  it('offers the 95th percentile and the heaviest even when steady use makes them equal to the average', () => {
    const calibration = dax(hours(0, 40, 2, 1));
    expect(availableBases(calibration)).toEqual([
      { basis: 'average', cuSeconds: 1 },
      { basis: 'p95', cuSeconds: 1 },
      { basis: 'heaviest', cuSeconds: 1 },
    ]);
  });

  it('shows a spread: a tenth of the hours five times dearer put the 95th percentile and the heaviest at 5', () => {
    const calibration = dax([...hours(0, 90, 3, 0.5), ...hours(100, 10, 3, 5)]);
    expect(names(calibration)).toEqual(['average', 'p95', 'heaviest']);
    expect(costFor(calibration, 'average')).toBeCloseTo(0.95, 6);
    expect(costFor(calibration, 'p95')).toBe(5);
    expect(costFor(calibration, 'heaviest')).toBe(5);
  });

  it('offers nothing when there is no average', () => {
    expect(availableBases(dax([]))).toEqual([]);
    expect(availableBases(undefined)).toEqual([]);
  });

  it('gives the figure of a basis, or null when the history has none', () => {
    const calibration = dax(hours(0, 40, 2, 1));
    expect(costFor(calibration, 'average')).toBe(1);
    expect(costFor(calibration, 'p95')).toBe(1);
    expect(costFor(dax([]), 'heaviest')).toBeNull();
    expect(costFor(dax([]), 'p95')).toBeNull();
  });
});

describe('profileFromHistory', () => {
  const base: ParametricProfile = {
    kind: 'parametric',
    id: 'starter',
    name: 'Typical questions',
    queriesPerQuestion: 3,
    daxCuMedian: 2,
    daxCuP95: 30,
    agentCuSeconds: 760,
  };
  const thinQueries = (queries: number) => history({ queries: { [MODEL]: usageOf([hour({ operation: 'Query', operations: queries, cuSeconds: queries * 0.2 })]) } });
  /** A model with a few costly queries among many cheap ones, as ManufacturingOps is. */
  const costly = () => {
    const usage = usageOf([
      hour({ operation: 'Query', operations: 900, cuSeconds: 100, hourStartUtc: '2026-11-12T20:00:00.000Z' }),
      hour({ operation: 'Query', operations: 52, cuSeconds: 251.25, hourStartUtc: '2026-11-14T18:00:00.000Z' }),
      hour({ operation: 'Query', operations: 1, cuSeconds: 3, hourStartUtc: '2026-11-15T01:00:00.000Z' }),
    ]);
    const heavy = heavyOf([{ itemId: MODEL, startUtc: '2026-11-14T18:32:13.000Z', cuSeconds: 15.008, durationSeconds: 1, status: 'Success' }], usage);
    return history({ queries: { [MODEL]: { ...usage, heavy } } });
  };

  it('sets the cost of a query so the forecast adds up the average the history measured, and keeps the rest', () => {
    const profile = profileFromHistory(base, calibrationFor(history(), MODEL), { name: 'Contoso' });
    expect(profile).toMatchObject({ id: 'starter', name: 'Contoso', queriesPerQuestion: 3, agentCuSeconds: 760 });
    expect(daxMean(profile.daxCuMedian, profile.daxCuP95)).toBeCloseTo(95.6 / 156, 3);
    expect(profile.daxCuP95 / profile.daxCuMedian).toBeCloseTo(DAX_TAIL, 1);
  });

  it('never touches the data agent’s cost: counting it is the admin’s choice', () => {
    const profile = profileFromHistory(base, calibrationFor(history(), MODEL), { name: 'x' });
    expect(profile.agentCuSeconds).toBe(base.agentCuSeconds);
  });

  it('counts the cost of the basis chosen, and the average unless said', () => {
    const calibration = calibrationFor(costly(), MODEL);
    const mean = (basis?: CostBasis) => {
      const profile = profileFromHistory(base, calibration, { name: 'x', basis });
      return daxMean(profile.daxCuMedian, profile.daxCuP95);
    };
    expect(mean()).toBeCloseTo(calibration.dax.mean as number, 3);
    expect(mean('heaviest')).toBeCloseTo(15.008, 3);
    expect(mean('p95')).toBeCloseTo(calibration.dax.p95 as number, 3);
  });

  it('keeps the cost of a sample that is too thin, unless the admin accepts it', () => {
    const calibration = calibrationFor(thinQueries(MIN_QUERIES - 1), MODEL);
    expect(profileFromHistory(base, calibration, { name: 'x' })).toMatchObject({ daxCuMedian: 2, daxCuP95: 30 });
    const accepted = profileFromHistory(base, calibration, { name: 'x', acceptThin: true });
    expect(daxMean(accepted.daxCuMedian, accepted.daxCuP95)).toBeCloseTo(0.2, 3);
  });

  it('keeps the whole cost when nothing was measured', () => {
    const empty = history({ ...summarizeAgents([]), queries: {} });
    expect(profileFromHistory(base, calibrationFor(empty, MODEL), { name: 'Typical questions' })).toEqual(base);
  });

  it('says when the queries of a model are enough to use', () => {
    expect(daxUsable(calibrationFor(history(), MODEL).dax, false)).toBe(true);
    expect(daxUsable(calibrationFor(thinQueries(5), MODEL).dax, false)).toBe(false);
    expect(daxUsable(calibrationFor(thinQueries(5), MODEL).dax, true)).toBe(true);
    expect(daxUsable(calibrationFor(history(), 'ffffffff-0000-0000-0000-000000000000').dax, true)).toBe(false);
    expect(daxUsable(undefined, true)).toBe(false);
  });
});
