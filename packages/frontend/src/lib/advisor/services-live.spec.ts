import { describe, expect, it, vi } from 'vitest';

import { createFakeExecutor, type FakeCapacity } from './baseline/fixtures/fake-executor';
import { toModelRows } from './baseline/fixtures/model-rows';
import { syntheticTimepoints } from './baseline/fixtures/synthetic';
import { DEFAULT_DAY_CHOICE, type BaselineSourceId, type DaxExecutor } from './baseline';
import { BaselineToolResultSchema, ProbeCostResultSchema } from './contracts';
import { createLiveServices, defaultLiveDeps, NOT_INSPECTED, PROBES_NEED_HOURS, PROBES_NEED_HOURS_REMEDY, type FabricCapacity, type LiveDeps } from './services-live';
import type { ProbePlanView, ProbeRunSummary } from './services';
import type { FabricIqCall } from './fabric-iq';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 0, 5, 0, 0, 0);
const NOW = new Date(START + 14 * DAY + 30 * 60_000);

const MSF1 = 'FAB1C015-0000-4000-8000-000000000015';
const MSF2 = 'FAB1C002-0000-4000-8000-000000000002';
const ramp = Array.from({ length: 24 }, (_, hour) => 10 + hour);

// The Capacity Metrics model's own SKU column lags resizes: it still says F64 for what is now an F8.
const metricsList: FakeCapacity[] = [
  { id: MSF1, name: 'capacity001', sku: 'F64', region: 'West US 3', state: 'Active' },
  { id: MSF2, name: 'capacity002', sku: 'F16', region: 'France Central', state: 'Active' },
];
const fabricList: FabricCapacity[] = [
  { id: MSF1.toLowerCase(), name: 'capacity001', sku: 'F8', region: 'West US 3', state: 'Active' },
  { id: MSF2.toLowerCase(), name: 'capacity002', sku: 'F16', region: 'France Central', state: 'Active' },
];

const rows = (skuCuSeconds: number) =>
  toModelRows(syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: ramp, skuCuSeconds }));

const unusedCall: FabricIqCall = async () => ({ ok: false, code: 'unused', message: 'not used' });
const credentialError = () => new Error('DatasetExecuteQueriesError 3242524690');

function scenario(sku: { current: string }) {
  return { getScenario: () => ({ baseline: { currentSku: sku.current } }) as never };
}

function deps(overrides: Partial<LiveDeps> & { metrics?: DaxExecutor; fuam?: DaxExecutor }): Partial<LiveDeps> {
  const { metrics, fuam, ...rest } = overrides;
  return {
    executor: (source: BaselineSourceId) => {
      const executor = source === 'fuam' ? fuam : metrics;
      if (!executor) throw new Error(`no ${source} executor in this test`);
      return executor;
    },
    fabricCapacities: async () => fabricList,
    inspectCall: unusedCall,
    probeCall: unusedCall,
    now: () => NOW,
    utcOffsetHours: () => 0,
    // Most tests here are about the Capacity Metrics model, which the admin has to choose: FUAM is the default.
    source: () => 'capacity-metrics',
    // The app is not connected to an accelerator, unless a test says so.
    eventsConnection: async () => ({ kind: 'not-connected' as const, message: '' }),
    readEventOperations: async () => ({ ok: false as const, code: 'unavailable', message: 'There is no backend in a test.' }),
    // The clock of the browser is Azure's, unless a test says it is not.
    clockOffsetMs: async () => 0,
    ...rest,
  };
}

const metricsModel = (fail?: Parameters<typeof createFakeExecutor>[0]['fail']) =>
  createFakeExecutor({ source: 'capacity-metrics', capacities: metricsList, rows: { [MSF1]: rows(240), [MSF2]: rows(480) }, fail });

describe('loadBaseline', () => {
  it('picks the active capacity of the planned size and trusts Fabric for its real SKU', async () => {
    const metrics = metricsModel();
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics }));

    const { result, baseline } = await services.loadBaseline({});

    expect(BaselineToolResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ ok: true, source: 'capacity-metrics', capacityName: 'capacity001', currentSku: 'F8' });
    expect(baseline?.capacityId).toBe(MSF1);
    // Rows were sampled on 240 CU seconds (an F8): a ramp of 10 to 33 percent comes back unchanged.
    expect(baseline?.hourlyAvgPct).toEqual(ramp);
  });

  it('uses the capacity that was asked for, with its own size', async () => {
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics: metricsModel() }));
    const { result } = await services.loadBaseline({ capacityName: 'capacity002' });
    expect(result).toMatchObject({ ok: true, capacityName: 'capacity002', currentSku: 'F16' });
  });

  it('tells the agent which days of the history the figures are of, and plans with the same days', async () => {
    const workingDays = createLiveServices(scenario({ current: 'F8' }), deps({ metrics: metricsModel(), dayChoice: () => DEFAULT_DAY_CHOICE }));
    const { result, baseline } = await workingDays.loadBaseline({});
    expect(BaselineToolResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ ok: true, daysUsed: '10 working days (Mon 5 Jan to Fri 16 Jan)' });
    // Every day of these rows is the same ramp, so the days chosen change what is said, not the load.
    expect(workingDays.baselineToPlanner(baseline as NonNullable<typeof baseline>).hourlyPct).toEqual(ramp);

    const oneDay = createLiveServices(
      scenario({ current: 'F8' }),
      deps({ metrics: metricsModel(), dayChoice: () => ({ mode: 'one', average: 'working', one: '2026-01-11' }) })
    );
    expect((await oneDay.loadBaseline({})).result).toMatchObject({ ok: true, daysUsed: 'Sun 11 Jan' });
  });

  it('asks which capacity when the planned size does not single one out, without reading any data', async () => {
    const metrics = metricsModel();
    const services = createLiveServices(scenario({ current: 'F64' }), deps({ metrics }));

    const { result, baseline } = await services.loadBaseline({});

    expect(baseline).toBeNull();
    expect(result).toMatchObject({ ok: false, code: 'error' });
    expect(JSON.stringify(result)).toContain('capacity001');
    expect(JSON.stringify(result)).toContain('capacity002');
    expect(metrics.calls.map((call) => call.kind)).toEqual(['capacities']);
  });

  it('remembers the capacity it read, so a later question needs no name', async () => {
    const sku = { current: 'F8' };
    const services = createLiveServices(scenario(sku), deps({ metrics: metricsModel() }));
    await services.loadBaseline({});

    sku.current = 'F64';
    const again = await services.loadBaseline({});

    expect(again.result).toMatchObject({ ok: true, capacityName: 'capacity001' });
  });

  it('falls back to the Capacity Metrics SKU when Fabric cannot confirm sizes, and says so', async () => {
    const only: FakeCapacity[] = [{ id: MSF1, name: 'capacity001', sku: 'F8', region: 'West US 3', state: 'Active' }];
    const metrics = createFakeExecutor({ source: 'capacity-metrics', capacities: only, rows: { [MSF1]: rows(240) } });
    const services = createLiveServices(scenario({ current: 'F64' }), deps({ metrics, fabricCapacities: async () => null }));

    const { result } = await services.loadBaseline({});

    expect(result).toMatchObject({ ok: true, currentSku: 'F8' });
    expect(result.ok && result.caveat).toContain('could not confirm the size');
  });

  it('refuses a capacity size the planner does not model', async () => {
    const ppu: FakeCapacity[] = [{ id: MSF1, name: 'Premium Per User', sku: 'PP3', region: 'West US 3', state: 'Active' }];
    const metrics = createFakeExecutor({ source: 'capacity-metrics', capacities: ppu });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, fabricCapacities: async () => null }));
    const { result } = await services.loadBaseline({});
    expect(result).toMatchObject({ ok: false, code: 'error' });
    expect(JSON.stringify(result)).toContain('does not model');
  });

  it('reads FUAM when the Capacity Metrics model cannot read its data, and says where the figures come from', async () => {
    const metrics = metricsModel((kind) => (kind === 'day' ? credentialError() : undefined));
    const fuam = createFakeExecutor({ source: 'fuam', capacities: metricsList, rows: { [MSF1]: rows(240) } });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, fuam }));

    const { result, baseline } = await services.loadBaseline({});

    expect(result).toMatchObject({ ok: true, source: 'fuam', capacityName: 'capacity001', currentSku: 'F8' });
    expect(result.ok && result.caveat).toContain('The Capacity Metrics model could not be read, so this comes from FUAM.');
    expect(baseline?.source).toBe('fuam');
  });

  it('reports the first failure, and that FUAM was tried, when both sources fail', async () => {
    const metrics = metricsModel((kind) => (kind === 'day' ? credentialError() : undefined));
    const fuam = createFakeExecutor({ source: 'fuam', capacities: metricsList, rows: {} });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, fuam }));

    const { result, baseline } = await services.loadBaseline({});

    expect(baseline).toBeNull();
    expect(result).toMatchObject({ ok: false, code: 'unavailable' });
    expect(result.ok === false && result.message).toContain('FUAM was tried as well');
    expect(result.ok === false && result.remedy).toContain('Data source credentials');
  });

  it('does not try FUAM for a problem that is not about the source', async () => {
    const metrics = metricsModel();
    const fuam = createFakeExecutor({ source: 'fuam', capacities: metricsList, rows: { [MSF1]: rows(240) } });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, fuam }));

    const { result } = await services.loadBaseline({ capacityName: 'no such capacity' });

    expect(result).toMatchObject({ ok: false, code: 'error' });
    expect(fuam.calls).toHaveLength(0);
  });

  describe('with FUAM, the default source', () => {
    it('is what is read when the admin chose nothing', () => {
      expect(defaultLiveDeps().source()).toBe('fuam');
    });

    it('reads FUAM, and never the Capacity Metrics model', async () => {
      const metrics = metricsModel();
      const fuam = createFakeExecutor({ source: 'fuam', capacities: metricsList, rows: { [MSF1]: rows(240) } });
      const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, fuam, source: () => 'fuam' }));

      const { result, baseline } = await services.loadBaseline({});

      expect(result).toMatchObject({ ok: true, source: 'fuam', capacityName: 'capacity001', currentSku: 'F8' });
      expect((result.ok && result.caveat) || '').not.toContain('Capacity Metrics model could not be read');
      expect(baseline?.source).toBe('fuam');
      expect(metrics.calls).toHaveLength(0);
    });

    it('says FUAM has no readings, and does not turn to the Capacity Metrics model, which Microsoft does not support', async () => {
      const metrics = metricsModel();
      const fuam = createFakeExecutor({ source: 'fuam', capacities: metricsList, rows: {} });
      const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, fuam, source: () => 'fuam' }));

      const { result, baseline } = await services.loadBaseline({});

      expect(baseline).toBeNull();
      expect(result).toMatchObject({ ok: false, code: 'no-data' });
      expect(result.ok === false && result.message).toContain('FUAM');
      expect(metrics.calls).toHaveLength(0);
    });
  });
});

/* ----------------------------------------------------------------------------------------- *
 * Probe costs
 * ----------------------------------------------------------------------------------------- */

const MODEL_ID = '0b7c1a2e-3d4f-4a5b-8c6d-7e8f9a0b1c2d';
const plan: ProbePlanView = {
  id: 'probe-1',
  modelArtifactId: MODEL_ID,
  modelName: 'Contoso Retail',
  repeats: 2,
  patterns: [{ id: 'a', tier: 'aggregate', description: 'Total', dax: 'EVALUATE ROW("a", 1)', weight: 1, executions: 2, reach: { tables: 0, columns: 0 } }],
  totalExecutions: 2,
  warnings: [],
};
const run: ProbeRunSummary = {
  executions: [
    { patternId: 'a', tier: 'aggregate', startedAt: '2026-01-19T10:05:10.000Z', endedAt: '2026-01-19T10:05:14.000Z', ok: true },
    { patternId: 'a', tier: 'aggregate', startedAt: '2026-01-19T10:06:10.000Z', endedAt: '2026-01-19T10:06:13.000Z', ok: true },
  ],
  executed: 2,
  failed: 0,
  skipped: 0,
  errors: [],
  startedAt: '2026-01-19T10:05:10.000Z',
  endedAt: '2026-01-19T10:06:13.000Z',
};

/** Answers the queries a cost read makes: the model's UTC offset, the item's capacity, the hour rows and the operation rows. */
function costExecutor(options: {
  itemCapacity?: string | null;
  hours?: Record<string, unknown>[];
  hourError?: unknown;
  /** The UTC offset of the Capacity Metrics model, whose clock the hour rows are on. Defaults to UTC. */
  offset?: number;
}): DaxExecutor & { queries: string[] } {
  const queries: string[] = [];
  const executor: DaxExecutor = async (query: string) => {
    queries.push(query);
    if (query === "EVALUATE 'Selected UTC Offset'") {
      return { columns: [], rows: [{ 'Selected UTC Offset[SelectedUTCOffset]': String(options.offset ?? 0) }] };
    }
    if (query.includes('Items[Item Id] =')) {
      const found = options.itemCapacity ? [{ '[capacityId]': options.itemCapacity, '[timestamp]': '2026-01-19T00:00:00' }] : [];
      return { columns: ['[capacityId]', '[timestamp]'], rows: found };
    }
    if (query.includes("'Metrics By Item Operation And Hour'")) {
      if (options.hourError) throw options.hourError;
      return { columns: [], rows: options.hours ?? [] };
    }
    if (query.includes("'Timepoint Interactive Detail'")) return { columns: [], rows: [] };
    if (/^EVALUATE Capacities$/.test(query)) {
      return {
        columns: [],
        rows: metricsList.map((c) => ({ 'Capacities[Capacity Id]': c.id, 'Capacities[Capacity name]': c.name, 'Capacities[SKU]': c.sku, 'Capacities[State]': c.state })),
      };
    }
    throw new Error(`unexpected query: ${query.slice(0, 60)}`);
  };
  return Object.assign(executor, { queries });
}

const hourRow = (hourStartUtc: string, cuSeconds: number, operations: number) => ({
  '[itemId]': MODEL_ID.toUpperCase(),
  '[itemName]': 'Contoso Retail',
  '[operation]': 'Query',
  '[hourStartUtc]': hourStartUtc,
  '[cuSeconds]': cuSeconds,
  '[operations]': operations,
  '[durationSeconds]': operations * 4,
  '[p50DurationMs]': 3000,
  '[p90DurationMs]': 6000,
  '[avgDurationMs]': 4000,
});

describe('readProbeCosts', () => {
  it('reads the capacity the model runs on from the item list and turns the probe hour into a cost', async () => {
    const metrics = costExecutor({ itemCapacity: MSF2, hours: [hourRow('2026-01-19T10:00:00', 24, 2)] });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics }));

    const result = await services.readProbeCosts(plan, run);

    expect(ProbeCostResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ ok: true, planId: 'probe-1', source: 'capacity-metrics' });
    expect(result.ok && result.mixtureMedianCuSeconds).toBeGreaterThan(0);
    const hourQuery = metrics.queries.find((q) => q.includes("'Metrics By Item Operation And Hour'")) ?? '';
    expect(hourQuery).toContain(MSF2);
  });

  it('falls back to the planned capacity when the item list does not know the model yet', async () => {
    const metrics = costExecutor({ itemCapacity: null, hours: [hourRow('2026-01-19T10:00:00', 24, 2)] });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics }));

    await services.readProbeCosts(plan, run);

    const hourQuery = metrics.queries.find((q) => q.includes("'Metrics By Item Operation And Hour'")) ?? '';
    expect(hourQuery).toContain(MSF1);
  });

  it('asks a model on another clock for the probe hours on that clock and reads its rows back as UTC', async () => {
    // The probe ran at 10:05 UTC. A model set up at UTC+2 calls that hour 12:00 and holds its rows under it.
    const metrics = costExecutor({ itemCapacity: MSF2, offset: 2, hours: [hourRow('2026-01-19T12:00:00', 24, 2)] });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics }));

    const result = await services.readProbeCosts(plan, run);

    const hourQuery = metrics.queries.find((q) => q.includes("'Metrics By Item Operation And Hour'")) ?? '';
    expect(hourQuery).toContain('[Datetime] >= DATE(2026, 1, 19) + TIME(6, 0, 0)');
    expect(hourQuery).toContain('[Datetime] < DATE(2026, 1, 19) + TIME(13, 0, 0)');
    expect(result).toMatchObject({ ok: true, planId: 'probe-1' });
    expect(result.ok && result.mixtureMedianCuSeconds).toBeGreaterThan(0);
  });

  it('reads the cost on UTC when the model does not tell its offset', async () => {
    const metrics = costExecutor({ itemCapacity: MSF2, hours: [hourRow('2026-01-19T10:00:00', 24, 2)] });
    const failing: DaxExecutor = async (query, signal) => {
      if (query === "EVALUATE 'Selected UTC Offset'") throw new Error('The table could not be found.');
      return metrics(query, signal);
    };
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics: Object.assign(failing, { queries: metrics.queries }) }));

    expect(await services.readProbeCosts(plan, run)).toMatchObject({ ok: true });
    const hourQuery = metrics.queries.find((q) => q.includes("'Metrics By Item Operation And Hour'")) ?? '';
    expect(hourQuery).toContain('[Datetime] >= DATE(2026, 1, 19) + TIME(4, 0, 0)');
  });

  it('says to wait when the Capacity Metrics model has no rows for the probe hour', async () => {
    const metrics = costExecutor({ itemCapacity: MSF1, hours: [] });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics }));
    expect(await services.readProbeCosts(plan, run)).toMatchObject({ ok: false, code: 'pending-refresh' });
  });

  it('explains an expired data source sign-in instead of showing the error', async () => {
    const metrics = costExecutor({ itemCapacity: MSF1, hourError: credentialError() });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics }));

    const result = await services.readProbeCosts(plan, run);

    expect(result).toMatchObject({ ok: false, code: 'unavailable' });
    expect(result.ok === false && result.remedy).toContain('Data source credentials');
    expect(JSON.stringify(result)).not.toContain('3242524690');
  });

  it('has nothing to measure before a probe ran', async () => {
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics: costExecutor({}) }));
    const empty: ProbeRunSummary = { ...run, executions: [], executed: 0, startedAt: null, endedAt: null };
    expect(await services.readProbeCosts(plan, empty)).toMatchObject({ ok: false, code: 'no-plan' });
  });

  it('are not offered with FUAM alone, which keeps a total per day: a few queries cannot be read back from it', async () => {
    const metrics = costExecutor({ itemCapacity: MSF1, hours: [hourRow('2026-01-19T10:00:00', 24, 2)] });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, source: () => 'fuam' }));

    expect(await services.buildProbePlan({} as never)).toEqual({ ok: false, issues: [PROBES_NEED_HOURS] });
    expect(await services.readProbeCosts(plan, run)).toEqual({ ok: false, code: 'unavailable', message: PROBES_NEED_HOURS, remedy: PROBES_NEED_HOURS_REMEDY });
    expect(metrics.queries).toHaveLength(0);
  });
});

describe('test queries read from the capacity events', () => {
  const connected = async () => ({ kind: 'connected' as const, database: 'Capacity Utilization' });

  it('are not planned for a model the advisor has not inspected: the app cannot check names it does not have', async () => {
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ source: () => 'fuam', eventsConnection: connected }));
    const found = await services.buildProbePlan(
      { modelArtifactId: MODEL_ID, modelName: 'Sales', patterns: [{ id: 'a', tier: 'aggregate', description: 'a', dax: 'EVALUATE ROW("t", 1)', weight: 1 }] },
      { catalog: null, settings: null, attempt: 0 }
    );
    expect(found).toEqual({ ok: false, issues: [NOT_INSPECTED] });
    expect(NOT_INSPECTED).toMatch(/inspect_semantic_model/);
  });

  const later = () => new Date('2026-01-19T10:08:00Z');
  const operations = [
    { startMs: Date.parse('2026-01-19T10:05:11.000Z'), durationMs: 16, cuSeconds: 0.256, delayMs: 0 },
    { startMs: Date.parse('2026-01-19T10:06:11.500Z'), durationMs: 16, cuSeconds: 0.496, delayMs: 0 },
  ];
  const arrived = () => vi.fn(async () => ({ ok: true as const, operations, truncated: false, database: 'Capacity Utilization' }));

  it('are offered with FUAM once the app is connected to the accelerator, and cost what their own operations cost', async () => {
    const metrics = costExecutor({});
    const readEventOperations = arrived();
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, source: () => 'fuam', eventsConnection: connected, readEventOperations, now: later }));

    // The request is not the gate's concern here: what matters is that FUAM no longer refuses the plan.
    expect(await services.buildProbePlan({} as never)).not.toEqual({ ok: false, issues: [PROBES_NEED_HOURS] });
    const result = await services.readProbeCosts(plan, run);
    expect(ProbeCostResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ ok: true, source: 'events', queries: 2 });
    expect(result.ok && result.mixtureMeanCuSeconds).toBeCloseTo(0.376, 6);
    // From a little before the first query was sent to a little after the last one answered.
    expect(readEventOperations).toHaveBeenCalledWith(MODEL_ID, '2026-01-19T10:04:55.000Z', '2026-01-19T10:06:28.001Z');
    expect(metrics.queries).toHaveLength(0);
  });

  it('are read from the events first even when the admin chose the Capacity Metrics app', async () => {
    const metrics = costExecutor({ itemCapacity: MSF1, hours: [hourRow('2026-01-19T10:00:00', 24, 2)] });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, eventsConnection: connected, readEventOperations: arrived(), now: later }));
    expect(await services.readProbeCosts(plan, run)).toMatchObject({ ok: true, source: 'events' });
    expect(metrics.queries).toHaveLength(0);
  });

  describe('when the clock of the browser is not Azure’s', () => {
    const ahead = 1_500;
    const shift = (iso: string | null, ms: number) => (iso === null ? null : new Date(Date.parse(iso) + ms).toISOString());
    // The same run, as a browser whose clock is 1.5 s ahead would have timed it.
    const timedAhead = { ...run, executions: run.executions.map((e) => ({ ...e, startedAt: shift(e.startedAt, ahead) as string, endedAt: shift(e.endedAt, ahead) })) };

    it('puts the queries on the capacity’s clock before the window is chosen and before they are matched, and says so', async () => {
      const readEventOperations = arrived();
      const services = createLiveServices(
        scenario({ current: 'F8' }),
        deps({ metrics: costExecutor({}), eventsConnection: connected, readEventOperations, clockOffsetMs: async () => ahead, now: () => new Date(later().getTime() + ahead) })
      );
      const result = await services.readProbeCosts(plan, timedAhead);
      // The window and the match are those of the exact clock.
      expect(readEventOperations).toHaveBeenCalledWith(MODEL_ID, '2026-01-19T10:04:55.000Z', '2026-01-19T10:06:28.001Z');
      expect(result).toMatchObject({ ok: true, source: 'events', queries: 2 });
      expect(result.ok && result.caveats.join(' ')).toContain('The clock of this browser is 1.5 s ahead of Azure’s');
    });

    it('moves the queries the other way when the browser is behind, and keeps quiet about an offset under half a second', async () => {
      const behind = createLiveServices(
        scenario({ current: 'F8' }),
        deps({ metrics: costExecutor({}), eventsConnection: connected, readEventOperations: arrived(), clockOffsetMs: async () => -ahead, now: () => new Date(later().getTime() - ahead) })
      );
      const behindRun = { ...run, executions: run.executions.map((e) => ({ ...e, startedAt: shift(e.startedAt, -ahead) as string, endedAt: shift(e.endedAt, -ahead) })) };
      const late = await behind.readProbeCosts(plan, behindRun);
      expect(late.ok && late.caveats.join(' ')).toContain('The clock of this browser is 1.5 s behind Azure’s');

      const small = createLiveServices(scenario({ current: 'F8' }), deps({ metrics: costExecutor({}), eventsConnection: connected, readEventOperations: arrived(), clockOffsetMs: async () => 300, now: later }));
      const result = await small.readProbeCosts(plan, run);
      expect(result.ok && result.caveats.join(' ')).not.toContain('clock of this browser');
    });

    it('reads as if the clock were exact when it could not be measured', async () => {
      const readEventOperations = arrived();
      const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics: costExecutor({}), eventsConnection: connected, readEventOperations, clockOffsetMs: async () => null, now: later }));
      await services.readProbeCosts(plan, run);
      expect(readEventOperations).toHaveBeenCalledWith(MODEL_ID, '2026-01-19T10:04:55.000Z', '2026-01-19T10:06:28.001Z');
    });
  });

  it('say when the events have not arrived yet, and wait for them instead of turning to the hours of the metrics', async () => {
    const metrics = costExecutor({ itemCapacity: MSF1, hours: [hourRow('2026-01-19T10:00:00', 24, 2)] });
    const readEventOperations = vi.fn(async () => ({ ok: true as const, operations: [], truncated: false, database: 'Capacity Utilization' }));
    const soon = () => new Date('2026-01-19T10:06:30Z');
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, eventsConnection: connected, readEventOperations, now: soon }));
    expect(await services.readProbeCosts(plan, run)).toMatchObject({ ok: false, code: 'pending-refresh', source: 'events' });
    expect(metrics.queries).toHaveLength(0);
  });

  it('turn to the Capacity Metrics app when the events cannot be read, but only when the admin chose it', async () => {
    const readEventOperations = vi.fn(async () => ({ ok: false as const, code: 'no-permission', message: 'The service principal cannot read this KQL database.' }));
    const metrics = costExecutor({ itemCapacity: MSF1, hours: [hourRow('2026-01-19T10:00:00', 24, 2)] });
    const chosen = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, eventsConnection: connected, readEventOperations, now: later }));
    expect(await chosen.readProbeCosts(plan, run)).toMatchObject({ ok: true, source: 'capacity-metrics' });

    const fuamMetrics = costExecutor({});
    const fuam = createLiveServices(scenario({ current: 'F8' }), deps({ metrics: fuamMetrics, source: () => 'fuam', eventsConnection: connected, readEventOperations, now: later }));
    expect(await fuam.readProbeCosts(plan, run)).toMatchObject({ ok: false, code: 'unavailable', source: 'events', message: 'The service principal cannot read this KQL database.' });
    expect(fuamMetrics.queries).toHaveLength(0);
  });

  it.each([
    ['not-allowed', 'This semantic model is not on the list of models this app may read.'],
    ['not-configured', 'The allow-list of this app is not set, so it reads no model. Ask the person who deployed the app to deploy it again with the allowed models.'],
  ])('say why the events cannot be used when the app refused the read (%s), and never turn to the metrics for that', async (code, message) => {
    const readEventOperations = vi.fn(async () => ({ ok: false as const, code, message }));
    const metrics = costExecutor({ itemCapacity: MSF1, hours: [hourRow('2026-01-19T10:00:00', 24, 2)] });
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics, eventsConnection: connected, readEventOperations, now: later }));
    expect(await services.readProbeCosts(plan, run)).toMatchObject({ ok: false, code: 'error', source: 'events', message });
    expect(metrics.queries).toHaveLength(0);
  });
});

/* ----------------------------------------------------------------------------------------- *
 * The rest is wiring: the right caller reaches the right service.
 * ----------------------------------------------------------------------------------------- */

describe('Fabric IQ wiring', () => {
  it('finds models through the data caller and runs probes through the summary-only caller', async () => {
    const inspectCall = vi.fn<FabricIqCall>(async () => ({
      ok: true,
      text: JSON.stringify({ searchQuery: 'x', totalResults: 0, artifacts: [] }),
      truncated: false,
    }));
    const probeCall = vi.fn<FabricIqCall>(async () => ({ ok: true, text: '{"rows":1,"columns":["a"]}', truncated: false }));
    const services = createLiveServices(scenario({ current: 'F8' }), deps({ metrics: costExecutor({}), inspectCall, probeCall }));

    await services.findModels({ query: 'sales' });
    expect(inspectCall).toHaveBeenCalledWith('DiscoverArtifacts', expect.objectContaining({ searchQuery: 'sales' }), undefined);
    expect(probeCall).not.toHaveBeenCalled();

    const progress = vi.fn();
    const summary = await services.runProbePlan(plan, { onProgress: progress, signal: new AbortController().signal });

    expect(probeCall).toHaveBeenCalledTimes(2);
    expect(probeCall.mock.calls[0][0]).toBe('ExecuteQuery');
    expect(summary).toMatchObject({ executed: 2, failed: 0, skipped: 0 });
    expect(progress).toHaveBeenCalled();
  });
});
