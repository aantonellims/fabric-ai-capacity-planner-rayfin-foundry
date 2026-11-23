import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CREDENTIAL_REMEDY, BaselineQueryError } from './errors';
import { connectorExecutor, toDaxTable } from './executor';
import { fetchCapacityBaseline } from './fetch';
import { createFakeExecutor } from './fixtures/fake-executor';
import { toModelRows } from './fixtures/model-rows';
import { syntheticTimepoints } from './fixtures/synthetic';
import type { DaxTable } from './types';

const executeQuery = vi.fn();
const connectors: Record<string, unknown> = {};
let clientHasConnectors = true;

// The proxy of the Rayfin SDK throws for a connector the app did not configure.
const connectorsProxy = new Proxy(connectors, {
  get(target, key: string) {
    if (!(key in target)) {
      throw Object.assign(new Error(`Connector "${key}" was accessed but has no configuration.`), {
        code: 'UNKNOWN_CONNECTOR',
      });
    }
    return target[key];
  },
});

vi.mock('@/lib/rayfin-client', () => ({
  getRayfinClient: () => Promise.resolve(clientHasConnectors ? { connectors: connectorsProxy } : {}),
}));

const wire = (rows: Record<string, unknown>[]) => ({
  status: 'Succeeded',
  output: { tables: [{ rows }], requestId: 'r1' },
  errors: [],
});

const rejection = async (promise: Promise<unknown>) => promise.then(
  () => {
    throw new Error('expected the promise to reject');
  },
  (error: unknown) => error
);

describe('connectorExecutor', () => {
  beforeEach(() => {
    executeQuery.mockReset();
    for (const key of Object.keys(connectors)) delete connectors[key];
    connectors.capacitymetrics = { executeQuery };
    connectors.fuamcore = { executeQuery };
    clientHasConnectors = true;
  });

  it('turns a wire-shaped response into rows keyed by column name', async () => {
    executeQuery.mockResolvedValue(wire([{ '[Timepoint]': '2025-12-17T08:02:30', '[bg]': 0.1 }]));
    const table = await connectorExecutor('fuam')('EVALUATE ROW("a", 1)');
    expect(table).toEqual({
      columns: ['[Timepoint]', '[bg]'],
      rows: [{ '[Timepoint]': '2025-12-17T08:02:30', '[bg]': 0.1 }],
    });
    expect(executeQuery).toHaveBeenCalledWith({ query: 'EVALUATE ROW("a", 1)' });
  });

  it('turns an already-normalized response into rows keyed by column name', async () => {
    executeQuery.mockResolvedValue({
      status: 'success',
      requestId: 'r2',
      table: {
        columns: [
          { name: 'Capacities[Capacity name]', dataType: 'String' },
          { name: 'Capacities[SKU]', dataType: 'String' },
        ],
        rows: [['capacity001', 'F8'], ['short']],
      },
    });
    const table = await connectorExecutor('capacity-metrics')('EVALUATE Capacities');
    expect(table.columns).toEqual(['Capacities[Capacity name]', 'Capacities[SKU]']);
    expect(table.rows).toEqual([
      { 'Capacities[Capacity name]': 'capacity001', 'Capacities[SKU]': 'F8' },
      { 'Capacities[Capacity name]': 'short', 'Capacities[SKU]': null },
    ]);
  });

  it('uses the connector of the source', async () => {
    const capacityMetrics = vi.fn().mockResolvedValue(wire([]));
    const fuam = vi.fn().mockResolvedValue(wire([]));
    connectors.capacitymetrics = { executeQuery: capacityMetrics };
    connectors.fuamcore = { executeQuery: fuam };
    await connectorExecutor('capacity-metrics')('EVALUATE Capacities');
    await connectorExecutor('fuam')('EVALUATE capacities');
    expect(capacityMetrics).toHaveBeenCalledTimes(1);
    expect(capacityMetrics).toHaveBeenCalledWith({ query: 'EVALUATE Capacities' });
    expect(fuam).toHaveBeenCalledTimes(1);
    expect(fuam).toHaveBeenCalledWith({ query: 'EVALUATE capacities' });
  });

  it('throws an error that already says what to do when the data source sign-in has expired', async () => {
    executeQuery.mockResolvedValue({
      status: 'error',
      requestId: 'r3',
      error: {
        category: 'api',
        code: 'DatasetExecuteQueriesError',
        message: 'Failed to execute the DAX query.',
        details: '{"error":{"pbi.error":{"details":[{"detail":{"value":"3242524690"}}]}}}',
      },
    });
    const error = await rejection(connectorExecutor('capacity-metrics')('EVALUATE ROW("a", 1)'));
    expect(error).toBeInstanceOf(BaselineQueryError);
    expect(error).toMatchObject({
      kind: 'unavailable',
      message: 'The Capacity Metrics model cannot read its data: the sign-in to its data source has expired.',
      remedy: CREDENTIAL_REMEDY,
    });
  });

  it('turns the errors of a wire-shaped response into typed errors too', async () => {
    executeQuery.mockResolvedValue({
      status: 'Succeeded',
      output: { tables: [], queryError: { message: "Query (1, 5) Failed to resolve name 'x'", code: 'q' } },
      errors: [],
    });
    const error = await rejection(connectorExecutor('fuam')('EVALUATE x'));
    expect(error).toMatchObject({ kind: 'error' });
    expect((error as Error).message).not.toContain("'x'");
  });

  it('turns a transport failure into a typed error', async () => {
    executeQuery.mockRejectedValue(Object.assign(new Error('Forbidden'), { name: 'NetworkError', status: 403 }));
    expect(await rejection(connectorExecutor('fuam')('EVALUATE capacities'))).toMatchObject({
      kind: 'no-permission',
      message: 'You do not have permission to query the FUAM model.',
    });

    executeQuery.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await rejection(connectorExecutor('fuam')('EVALUATE capacities'))).toMatchObject({ kind: 'unavailable' });
  });

  it('says the app is not connected when the connector is missing', async () => {
    delete connectors.fuamcore;
    expect(await rejection(connectorExecutor('fuam')('EVALUATE capacities'))).toMatchObject({
      kind: 'error',
      message: 'This app is not connected to the FUAM model.',
    });

    clientHasConnectors = false;
    expect(await rejection(connectorExecutor('capacity-metrics')('EVALUATE Capacities'))).toMatchObject({
      kind: 'error',
      message: 'This app is not connected to the Capacity Metrics model.',
    });
  });

  it('stops waiting when the signal aborts, before or during the call', async () => {
    const before = new AbortController();
    before.abort();
    const early = await rejection(connectorExecutor('fuam')('EVALUATE capacities', before.signal));
    expect(early).toMatchObject({ name: 'AbortError' });
    expect(executeQuery).not.toHaveBeenCalled();

    executeQuery.mockReturnValue(new Promise(() => {}));
    const during = new AbortController();
    const pending = rejection(connectorExecutor('fuam')('EVALUATE capacities', during.signal));
    await Promise.resolve();
    during.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
  });

  it('reads the baseline end to end through the connector when no executor is given', async () => {
    const START = Date.UTC(2026, 0, 5);
    const id = 'FAB1C015-0000-4000-8000-000000000015';
    const ramp = Array.from({ length: 24 }, (_, hour) => 10 + hour);
    const model = createFakeExecutor({
      source: 'fuam',
      rows: { [id]: toModelRows(syntheticTimepoints({ startMs: START, days: 7, utcOffsetHours: 0, hourlyPct: ramp, skuCuSeconds: 240 })) },
    });
    executeQuery.mockImplementation(async ({ query }: { query: string }) => {
      const answer: DaxTable = await model(query);
      return wire(answer.rows);
    });

    const result = await fetchCapacityBaseline({
      source: 'fuam',
      capacityId: id,
      days: 7,
      utcOffsetHours: 0,
      currentSku: 'F8',
      now: new Date(START + 7 * 24 * 3_600_000 + 60_000),
    });
    expect(result.ok && result.baseline.hourlyAvgPct).toEqual(ramp);
    expect(executeQuery).toHaveBeenCalledTimes(8);
  });
});

describe('toDaxTable', () => {
  it('keeps the column order and fills a missing cell with null', () => {
    expect(
      toDaxTable({
        columns: [
          { name: 'a', dataType: 'Int64' },
          { name: 'b', dataType: 'String' },
        ],
        rows: [[1], [2, 'x']],
      })
    ).toEqual({ columns: ['a', 'b'], rows: [{ a: 1, b: null }, { a: 2, b: 'x' }] });
  });
});
