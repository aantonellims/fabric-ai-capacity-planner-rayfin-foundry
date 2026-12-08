import { describe, expect, it } from 'vitest';

import { BaselineToolResultSchema, CapacityBaselineSchema } from '@/lib/advisor/contracts';

import { createFakeExecutor, type FakeCapacity } from './fixtures/fake-executor';
import { FUAM_SAMPLE_CAPACITY_ID, fuamSampleRows } from './fixtures/fuam-sample';
import { toModelRows } from './fixtures/model-rows';
import { syntheticTimepoints } from './fixtures/synthetic';
import { CREDENTIAL_REMEDY } from './errors';
import { fetchCapacityBaseline, listMetricsCapacities } from './fetch';
import { toBaselineToolResult } from './mapping';
import type { BaselineFetchOptions } from './types';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 0, 5, 0, 0, 0);
const ID = 'FAB1C015-0000-4000-8000-000000000015';
const ramp = Array.from({ length: 24 }, (_, hour) => 10 + hour);

const options = (overrides: Partial<BaselineFetchOptions> = {}): BaselineFetchOptions => ({
  source: 'fuam',
  capacityId: ID,
  capacityName: 'capacity001',
  days: 14,
  utcOffsetHours: 0,
  currentSku: 'F8',
  now: new Date(START + 14 * DAY + 30 * 60_000),
  ...overrides,
});

const capacities: FakeCapacity[] = [
  { id: ID, name: 'capacity001', sku: 'F8', region: 'West US 3', state: 'Active' },
  { id: 'FAB1C002-0000-4000-8000-000000000002', name: 'capacity002', sku: 'F16', region: 'France Central', state: 'Suspended' },
];

/** Two weeks sampled on an F4, so the plan on an F8 sees half of every reading. */
const f4Rows = () =>
  toModelRows(syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: ramp, skuCuSeconds: 120 }));

describe('fetchCapacityBaseline from FUAM', () => {
  it('reads a window of clean data and converts it to the plan SKU', async () => {
    const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: f4Rows() } });
    const result = await fetchCapacityBaseline(options(), execute);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { baseline } = result;
    expect(CapacityBaselineSchema.safeParse(baseline).success).toBe(true);
    expect(baseline).toMatchObject({
      source: 'fuam',
      capacityId: ID,
      capacityName: 'capacity001',
      currentSku: 'F8',
      utcOffsetHours: 0,
      window: { from: '2026-01-05T00:00:00.000Z', to: '2026-01-19T00:00:00.000Z', days: 14 },
    });
    expect(baseline.hourlyAvgPct).toEqual(ramp.map((value) => value / 2));
    expect(baseline.hourlyP95Pct).toEqual(ramp.map((value) => value / 2));
    expect(baseline.summary).toEqual({ avgPct: 10.75, peakPct: 16.5 });
    expect(baseline.quality).toEqual({
      newestTimepoint: '2026-01-18T23:59:30.000Z',
      ageHours: 0.5,
      stale: false,
      coveragePct: 100,
      outliersExcluded: 0,
      throttledMinutes: 0,
      rejectedMinutes: 0,
      samplingSkuCu: 4,
      flags: [],
    });
  });

  it('asks for the newest timepoint once and then for each UTC day', async () => {
    const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: f4Rows() } });
    await fetchCapacityBaseline(options(), execute);
    expect(execute.calls.map((call) => call.kind)).toEqual(['newest', ...Array<string>(14).fill('day')]);
    expect(execute.calls[1].query).toContain('DATE(2026, 1, 5)');
    expect(execute.calls[14].query).toContain('DATE(2026, 1, 18)');
  });

  it('finds a capacity whichever way its id is spelled', async () => {
    const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: f4Rows() } });
    const result = await fetchCapacityBaseline(options({ capacityId: ID.toLowerCase() }), execute);
    expect(result.ok && result.baseline.summary.peakPct).toBe(16.5);
  });

  it('reports progress, never more than three queries at a time', async () => {
    const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: f4Rows() }, latencyMs: 2 });
    const progress: [number, number][] = [];
    const result = await fetchCapacityBaseline(options({ onProgress: (done, total) => progress.push([done, total]) }), execute);
    expect(result.ok).toBe(true);
    expect(progress[0]).toEqual([0, 14]);
    expect(progress[progress.length - 1]).toEqual([14, 14]);
    expect(progress.map(([done]) => done)).toEqual(Array.from({ length: 15 }, (_, index) => index));
    expect(execute.maxInFlight).toBe(3);
  });

  it('uses the local clock: a day is read in the offset it is planned in', async () => {
    // Local midnight at UTC+2 is 22:00 UTC the evening before.
    const localStart = START - 2 * HOUR;
    const rows = toModelRows(syntheticTimepoints({ startMs: localStart, days: 14, utcOffsetHours: 2, hourlyPct: ramp, skuCuSeconds: 240 }));
    const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: rows } });
    const now = new Date(localStart + 14 * DAY + 10 * 60_000);
    const result = await fetchCapacityBaseline(options({ utcOffsetHours: 2, now }), execute);
    expect(result.ok && result.baseline.hourlyAvgPct).toEqual(ramp);
    expect(result.ok && result.baseline.window).toEqual({
      from: '2026-01-04T22:00:00.000Z',
      to: '2026-01-18T22:00:00.000Z',
      days: 14,
    });
    expect(execute.calls.filter((call) => call.kind === 'day')).toHaveLength(15);
  });

  it('clamps days to 1..28 and accepts a Premium SKU name', async () => {
    const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: f4Rows() } });
    const long = await fetchCapacityBaseline(options({ days: 100 }), execute);
    expect(long.ok && long.baseline.window.days).toBe(28);
    const short = await fetchCapacityBaseline(options({ days: 0 }), execute);
    expect(short.ok && short.baseline.window.days).toBe(1);
    const premium = await fetchCapacityBaseline(options({ currentSku: 'P1' }), execute);
    expect(premium.ok && premium.baseline.currentSku).toBe('F64');
  });

  it('refuses a size the planner does not model and an id that is not an id, before asking anything', async () => {
    const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: f4Rows() } });
    const sku = await fetchCapacityBaseline(options({ currentSku: 'F7' }), execute);
    expect(sku).toMatchObject({ ok: false, code: 'error', message: '"F7" is not a capacity size the planner models.' });
    const id = await fetchCapacityBaseline(options({ capacityId: 'x" } EVALUATE ROW("a", 1) //' }), execute);
    expect(id).toMatchObject({ ok: false, code: 'error', message: 'That is not a valid capacity id.' });
    expect(execute.calls).toHaveLength(0);
  });

  it('says there is no data when FUAM has nothing for the capacity, and what to refresh', async () => {
    const execute = createFakeExecutor({ source: 'fuam', rows: {} });
    expect(await fetchCapacityBaseline(options(), execute)).toEqual({
      ok: false,
      code: 'no-data',
      message: 'FUAM has no capacity readings for this capacity yet.',
      remedy: 'Refresh FUAM (run its Load_Capacity_Metrics_E2E pipeline), then read again, or pick another capacity.',
    });
  });
});

describe('fetchCapacityBaseline on real FUAM readings', () => {
  const sample = () => createFakeExecutor({ source: 'fuam', rows: { [FUAM_SAMPLE_CAPACITY_ID]: fuamSampleRows() } });
  const sampleOptions = (now: string) =>
    options({ capacityId: FUAM_SAMPLE_CAPACITY_ID.toLowerCase(), days: 5, now: new Date(now) });

  // Checked against a separate computation straight from the raw FUAM rows of the capacity: the mean of the readings of
  // each hour the capacity ran (an hour with readings for at least half of its timepoints), over the days that ran it.
  // The capacity was paused most of the time, so counting its paused hours as zero would give 6.52 and 25.64 at 11:00.
  const AVG = [1.58, 0, 0, 0, 0, 0, 0, 0, 1.27, 0.02, 0.43, 10.87, 3.07, 0.22, 1.08, 1.26, 1.54, 3.32, 1.99, 0.54, 0.74, 1.14, 1.32, 1.46];
  const P95 = [2.67, 0, 0, 0, 0, 0, 0, 0, 1.27, 0.02, 0.78, 28.78, 5.63, 0.25, 2.57, 3.13, 3.85, 8.66, 4.69, 0.95, 1.5, 1.91, 2.24, 2.5];

  it('turns sparse readings of an F4 into the load of an F8, with honest flags', async () => {
    const result = await fetchCapacityBaseline(sampleOptions('2025-12-18T12:00:00Z'), sample());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { baseline } = result;
    expect(baseline.hourlyAvgPct).toEqual(AVG);
    expect(baseline.hourlyP95Pct).toEqual(P95);
    expect(baseline.summary).toEqual({ avgPct: 1.33, peakPct: 28.78 });
    expect(baseline.window).toEqual({ from: '2025-12-13T12:00:00.000Z', to: '2025-12-18T12:00:00.000Z', days: 5 });
    expect(baseline.quality).toEqual({
      newestTimepoint: '2025-12-18T11:59:30.000Z',
      ageHours: 0,
      stale: false,
      coveragePct: 32.2,
      outliersExcluded: 4,
      throttledMinutes: 11,
      rejectedMinutes: 0,
      samplingSkuCu: 4,
      flags: ['sparse', 'outliers', 'throttled'],
    });
  });

  it('ends the window at the newest reading when the data is old, and says so', async () => {
    const result = await fetchCapacityBaseline(sampleOptions('2026-11-13T18:00:00Z'), sample());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { baseline } = result;
    expect(baseline.hourlyAvgPct).toEqual(AVG);
    expect(baseline.hourlyP95Pct).toEqual(P95);
    expect(baseline.window.to).toBe('2025-12-18T12:00:00.000Z');
    expect(baseline.quality).toMatchObject({
      stale: true,
      ageHours: 7926,
      newestTimepoint: '2025-12-18T11:59:30.000Z',
      flags: ['stale', 'sparse', 'outliers', 'throttled'],
    });

    const tool = toBaselineToolResult(result);
    expect(BaselineToolResultSchema.safeParse(tool).success).toBe(true);
    expect(tool.ok && tool.caveat).toBe(
      'Data is 330 days old, only 32% of the period has readings (a paused capacity writes none, and those hours are not counted as load), 4 pause or resume spikes, holding 49.2% of the consumption of the days these figures are of, were left out, so the existing load is understated (a baseline that keeps that consumption is offered when the load is read in step 2) and requests were delayed for about 11 minutes.'
    );
    expect(tool.ok && tool.busiestHour).toBe(11);
  });

  it('shows more of the same capacity as a larger plan SKU holds less of it', async () => {
    const onF8 = await fetchCapacityBaseline(sampleOptions('2025-12-18T12:00:00Z'), sample());
    const onF64 = await fetchCapacityBaseline({ ...sampleOptions('2025-12-18T12:00:00Z'), currentSku: 'F64' }, sample());
    expect(onF8.ok && onF64.ok).toBe(true);
    if (!onF8.ok || !onF64.ok) return;
    expect(onF64.baseline.hourlyP95Pct[11]).toBeCloseTo(onF8.baseline.hourlyP95Pct[11] / 8, 1);
  });
});

describe('fetchCapacityBaseline from the Capacity Metrics model', () => {
  const metricsRows = () => ({ [ID]: f4Rows() });

  it('reads the model through its capacity parameter, with the id as the model spells it', async () => {
    const execute = createFakeExecutor({ source: 'capacity-metrics', rows: metricsRows() });
    const result = await fetchCapacityBaseline(options({ source: 'capacity-metrics', capacityId: ID.toLowerCase() }), execute);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.baseline.source).toBe('capacity-metrics');
    expect(result.baseline.hourlyAvgPct).toEqual(ramp.map((value) => value / 2));
    expect(result.baseline.quality.flags).toEqual([]);
    expect(execute.calls.map((call) => call.kind)).toEqual(['offset', ...Array<string>(14).fill('day')]);
    expect(execute.calls[1].query).toContain(`MPARAMETER 'CapacitiesList' = { "${ID}" }`);
  });

  it.each([-5.5, 2, 5.75, 12])('reads a model whose clock is UTC%s and still returns the same UTC hours', async (modelOffset) => {
    const onUtc = createFakeExecutor({ source: 'capacity-metrics', rows: metricsRows() });
    const shifted = createFakeExecutor({ source: 'capacity-metrics', rows: metricsRows(), utcOffsetHours: modelOffset });
    const expected = await fetchCapacityBaseline(options({ source: 'capacity-metrics' }), onUtc);
    const result = await fetchCapacityBaseline(options({ source: 'capacity-metrics' }), shifted);

    expect(expected.ok && result.ok).toBe(true);
    if (!expected.ok || !result.ok) return;
    expect(result.baseline).toEqual(expected.baseline);
    expect(result.baseline.hourlyAvgPct).toEqual(ramp.map((value) => value / 2));
    expect(result.baseline.quality).toMatchObject({ coveragePct: 100, flags: [] });
    expect(shifted.calls[0].kind).toBe('offset');
    expect(shifted.calls[1].query).toContain('FILTER(Timepoints, Timepoints[Timepoint] >=');
    expect(shifted.calls[1].query).not.toContain('Timepoints[Date]');
  });

  it('reads a day of a shifted model across the local midnight, with the offset of the plan on top', async () => {
    // The plan reads local hours at UTC+2 while the model's own clock is UTC-5: the two offsets are independent.
    const shifted = createFakeExecutor({ source: 'capacity-metrics', rows: metricsRows(), utcOffsetHours: -5 });
    const onUtc = createFakeExecutor({ source: 'capacity-metrics', rows: metricsRows() });
    const now = new Date(START + 14 * DAY + 10 * 60_000);
    const a = await fetchCapacityBaseline(options({ source: 'capacity-metrics', utcOffsetHours: 2, now }), onUtc);
    const b = await fetchCapacityBaseline(options({ source: 'capacity-metrics', utcOffsetHours: 2, now }), shifted);
    expect(a.ok && b.ok).toBe(true);
    expect(b).toEqual(a);
  });

  it('takes the times as UTC, and says so, when the model does not tell its offset', async () => {
    const execute = createFakeExecutor({
      source: 'capacity-metrics',
      rows: metricsRows(),
      fail: (kind) => (kind === 'offset' ? new Error('The table or column could not be found.') : undefined),
    });
    const result = await fetchCapacityBaseline(options({ source: 'capacity-metrics' }), execute);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.baseline.hourlyAvgPct).toEqual(ramp.map((value) => value / 2));
    expect(result.baseline.quality.flags).toEqual(['offset-assumed']);
    expect(CapacityBaselineSchema.safeParse(result.baseline).success).toBe(true);
    const tool = toBaselineToolResult(result);
    expect(tool.ok && tool.caveat).toBe("The model's UTC offset could not be read, so its times were taken as UTC.");
  });

  it('does not read an offset from FUAM, which is UTC', async () => {
    const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: f4Rows() } });
    await fetchCapacityBaseline(options(), execute);
    expect(execute.calls.some((call) => call.kind === 'offset')).toBe(false);
  });

  it('ends the window at the newest reading it finds when the capacity has been idle', async () => {
    const execute = createFakeExecutor({ source: 'capacity-metrics', rows: metricsRows() });
    const now = new Date(START + 14 * DAY + 10 * DAY + 30 * 60_000);
    const result = await fetchCapacityBaseline(options({ source: 'capacity-metrics', now }), execute);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.baseline.window).toEqual({ from: '2026-01-05T00:00:00.000Z', to: '2026-01-19T00:00:00.000Z', days: 14 });
    expect(result.baseline.hourlyAvgPct).toEqual(ramp.map((value) => value / 2));
    expect(result.baseline.quality).toMatchObject({ stale: true, ageHours: 240.5, flags: ['stale'] });
  });

  it('does not take timepoints that have not happened yet for a reading', async () => {
    // The model's calendar runs ahead of its data: those timepoints come back with a size and no use.
    const future = Array.from({ length: 3 * 2880 }, (_, index) => ({
      Timepoint: new Date(START + 24 * DAY + HOUR + index * 30_000).toISOString().slice(0, 19),
      bg: null,
      int: null,
      cu: 240,
      delay: null,
      rej: null,
      bgRej: null,
    }));
    const execute = createFakeExecutor({ source: 'capacity-metrics', rows: { [ID]: [...f4Rows(), ...future] } });
    const now = new Date(START + 24 * DAY + 30 * 60_000);
    const result = await fetchCapacityBaseline(options({ source: 'capacity-metrics', now }), execute);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.baseline.window.to).toBe('2026-01-19T00:00:00.000Z');
    expect(result.baseline.quality).toMatchObject({ stale: true, newestTimepoint: '2026-01-18T23:59:30.000Z' });
  });

  it('explains an empty window with the date the model last refreshed its calendar', async () => {
    const execute = createFakeExecutor({ source: 'capacity-metrics', rows: {}, calendarEnd: '2026-05-22' });
    const result = await fetchCapacityBaseline(options({ source: 'capacity-metrics', now: new Date('2026-11-13T18:00:00Z') }), execute);
    expect(result).toEqual({
      ok: false,
      code: 'no-data',
      message:
        'The Capacity Metrics model has no readings for the last 14 days. Its calendar ends on 22 May 2026, so it has probably not been refreshed since.',
      remedy: 'Refresh the semantic model in Fabric, then try again.',
    });
  });

  it('does not blame the refresh when the calendar is current, or when it cannot be read', async () => {
    const current = createFakeExecutor({ source: 'capacity-metrics', rows: {}, calendarEnd: '2026-11-13' });
    const a = await fetchCapacityBaseline(options({ source: 'capacity-metrics', now: new Date('2026-11-13T18:00:00Z') }), current);
    expect(a).toMatchObject({ ok: false, code: 'no-data', message: 'The Capacity Metrics model has no readings for this capacity in the last 14 days.' });

    const broken = createFakeExecutor({
      source: 'capacity-metrics',
      rows: {},
      fail: (kind) => (kind === 'calendar' ? new Error('boom') : undefined),
    });
    const b = await fetchCapacityBaseline(options({ source: 'capacity-metrics', now: new Date('2026-11-13T18:00:00Z') }), broken);
    expect(b).toMatchObject({ ok: false, code: 'no-data' });
  });

  it('says the sign-in to the data source has expired when every day fails like that', async () => {
    const expired = {
      category: 'api',
      code: 'DatasetExecuteQueriesError',
      message: 'Failed to execute the DAX query.',
      details: 'AnalysisServicesErrorCode 3242524690',
    };
    const execute = createFakeExecutor({
      source: 'capacity-metrics',
      capacities,
      rows: metricsRows(),
      fail: (kind) => (kind === 'day' ? expired : undefined),
    });
    const result = await fetchCapacityBaseline(options({ source: 'capacity-metrics' }), execute);
    expect(result).toEqual({
      ok: false,
      code: 'unavailable',
      message: 'The Capacity Metrics model cannot read its data: the sign-in to its data source has expired.',
      remedy: CREDENTIAL_REMEDY,
    });

    // The capacity list is an Import table: it still answers.
    const listed = await listMetricsCapacities(execute, 'capacity-metrics');
    expect(listed.ok && listed.capacities.map((capacity) => capacity.name)).toEqual(['capacity001', 'capacity002']);

    const tool = toBaselineToolResult(result);
    expect(BaselineToolResultSchema.safeParse(tool).success).toBe(true);
    expect(tool).toMatchObject({ ok: false, code: 'unavailable', remedy: CREDENTIAL_REMEDY });
  });
});

describe('failures and cancelling', () => {
  it('returns a refusal as no-permission', async () => {
    const execute = createFakeExecutor({
      source: 'fuam',
      rows: { [ID]: f4Rows() },
      fail: () => Object.assign(new Error('Request failed'), { status: 403 }),
    });
    const result = await fetchCapacityBaseline(options(), execute);
    expect(result).toMatchObject({ ok: false, code: 'no-permission', message: 'You do not have permission to query the FUAM model.' });
  });

  it('stops asking once one day has failed', async () => {
    const execute = createFakeExecutor({
      source: 'fuam',
      rows: { [ID]: f4Rows() },
      latencyMs: 5,
      fail: (kind) => (kind === 'day' ? new TypeError('Failed to fetch') : undefined),
    });
    const result = await fetchCapacityBaseline(options(), execute);
    expect(result).toMatchObject({ ok: false, code: 'unavailable' });
    expect(execute.calls.filter((call) => call.kind === 'day').length).toBeLessThanOrEqual(3);
  });

  it('does not throw when the executor throws something strange', async () => {
    for (const thrown of ['text', 42, null, undefined, { weird: true }]) {
      const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: f4Rows() }, fail: () => thrown ?? new Error('x') });
      const result = await fetchCapacityBaseline(options(), execute);
      expect(result.ok).toBe(false);
    }
  });

  it('comes back as cancelled, without asking for more, when the caller aborts mid-way', async () => {
    const controller = new AbortController();
    const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: f4Rows() }, latencyMs: 3 });
    const result = await fetchCapacityBaseline(
      options({ signal: controller.signal, onProgress: (done) => done >= 2 && controller.abort() }),
      execute
    );
    expect(result).toEqual({ ok: false, code: 'error', message: 'The read was cancelled.', remedy: null });
    expect(execute.calls.filter((call) => call.kind === 'day').length).toBeLessThan(14);
  });

  it('does nothing when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const execute = createFakeExecutor({ source: 'fuam', rows: { [ID]: f4Rows() } });
    const result = await fetchCapacityBaseline(options({ signal: controller.signal }), execute);
    expect(result).toMatchObject({ ok: false, message: 'The read was cancelled.' });
    expect(execute.calls).toHaveLength(0);
  });
});

describe('listMetricsCapacities', () => {
  it('lists the capacities of the Capacity Metrics model', async () => {
    const execute = createFakeExecutor({ source: 'capacity-metrics', capacities });
    const result = await listMetricsCapacities(execute, 'capacity-metrics');
    expect(result).toEqual({
      ok: true,
      capacities: [
        { id: ID, name: 'capacity001', sku: 'F8', region: 'West US 3', state: 'Active' },
        { id: 'FAB1C002-0000-4000-8000-000000000002', name: 'capacity002', sku: 'F16', region: 'France Central', state: 'Suspended' },
      ],
    });
    expect(execute.calls).toEqual([{ kind: 'capacities', query: 'EVALUATE Capacities' }]);
  });

  it('lists the capacities of FUAM without the deleted ones', async () => {
    const execute = createFakeExecutor({
      source: 'fuam',
      capacities: [...capacities, { id: 'AAAAAAAA-0000-4000-8000-000000000000', name: 'gone', sku: 'F2', region: '', state: 'Active', deleted: true }],
    });
    const result = await listMetricsCapacities(execute, 'fuam');
    expect(result.ok && result.capacities.map((capacity) => capacity.name)).toEqual(['capacity001', 'capacity002']);
    expect(execute.calls[0].query).toBe('EVALUATE capacities');
  });

  it('returns the failure instead of throwing', async () => {
    const execute = createFakeExecutor({ source: 'fuam', fail: () => ({ category: 'network', message: 'offline' }) });
    expect(await listMetricsCapacities(execute, 'fuam')).toMatchObject({ ok: false, code: 'unavailable' });
  });
});
