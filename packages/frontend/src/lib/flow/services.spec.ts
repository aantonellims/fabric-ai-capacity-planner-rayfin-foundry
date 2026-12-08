import { describe, expect, it, vi } from 'vitest';

import { BaselineQueryError, CREDENTIAL_REMEDY, type DaxExecutor, type DaxTable } from '@/lib/advisor/baseline';
import type { FabricIqCall } from '@/lib/advisor/fabric-iq';
import type { FabricCapacity } from '@/lib/advisor/services-live';

import { EVERY_MODEL } from './allowance';
import { createLiveFlowServices, mergeCapacities } from './services';

const F8 = 'FAB1C015-0000-4000-8000-000000000015';
const MODEL = 'FAB1C019-0000-4000-8000-000000000019';
const NOW = new Date('2026-11-14T12:00:00Z');

const metricsCapacity = (over: Record<string, unknown> = {}) => ({
  '[Capacity Id]': F8,
  '[Capacity name]': 'capacity001',
  '[SKU]': 'F64',
  '[Region without default]': 'West US 3',
  '[State]': 'Active',
  ...over,
});

const modelRow = (over: Record<string, unknown> = {}) => ({
  '[itemId]': MODEL,
  '[itemName]': 'Contoso Retail (AI CU demo)',
  '[workspaceId]': 'FAB1C007-0000-4000-8000-000000000007',
  '[workspaceName]': 'AI CU Planner',
  '[capacityId]': F8,
  '[timestamp]': '2026-11-14T10:00:00',
  ...over,
});

const fabric = (over: Partial<FabricCapacity> = {}): FabricCapacity => ({
  id: F8.toLowerCase(),
  name: 'capacity001',
  sku: 'F8',
  region: 'West US 3',
  state: 'Active',
  ...over,
});

const table = (rows: Record<string, unknown>[]): DaxTable => ({ columns: [], rows });

/** A FUAM that answers the queries the flow asks, and remembers them. */
function fuam() {
  const seen: string[] = [];
  const execute: DaxExecutor = async (query) => {
    seen.push(query);
    if (query === 'EVALUATE capacities') {
      return table([{ '[CapacityId]': F8, '[displayName]': 'capacity001', '[sku]': 'F8', '[region]': 'West US 3', '[state]': 'Active', '[fuam_deleted]': null }]);
    }
    if (query.includes('active_items[type] = "SemanticModel"')) return table([modelRow()]);
    if (query.includes('FILTER(active_items, active_items[id]')) return table([{ '[capacityId]': F8, '[timestamp]': '2026-11-14T10:00:00' }]);
    return table([]);
  };
  return { execute, seen };
}

/** A Capacity Metrics model that answers the queries the flow asks, and remembers them. */
function model(over: { fail?: unknown; items?: Record<string, unknown>[] } = {}) {
  const seen: string[] = [];
  const execute: DaxExecutor = async (query) => {
    seen.push(query);
    if (over.fail !== undefined) throw over.fail;
    if (query.startsWith('EVALUATE Capacities')) return table([metricsCapacity(), metricsCapacity({ '[Capacity Id]': 'AAAA', '[Capacity name]': 'other', '[SKU]': '' })]);
    if (query.includes('Items[Item kind] IN')) return table([modelRow()]);
    if (query.includes('FILTER(Items, Items[Item Id]')) return table(over.items ?? [{ '[capacityId]': F8, '[timestamp]': '2026-11-14T10:00:00' }]);
    return table([]);
  };
  return { execute, seen };
}

describe('mergeCapacities', () => {
  it('prefers the size Fabric reports over the one the metrics model kept', () => {
    const [capacity] = mergeCapacities([{ id: F8, name: 'capacity001', sku: 'F64', region: 'West US 3', state: 'Active' }], [fabric()]);
    expect(capacity).toEqual({ id: F8.toLowerCase(), name: 'capacity001', state: 'Active', region: 'West US 3', sku: 'F8', skuSource: 'fabric' });
  });

  it('falls back to the metrics model when Fabric cannot say, and says so when neither can', () => {
    const metrics = [
      { id: F8, name: 'a', sku: 'F64', region: '', state: 'Active' },
      { id: 'b', name: 'b', sku: '', region: '', state: 'Paused' },
    ];
    expect(mergeCapacities(metrics, null).map((c) => [c.sku, c.skuSource])).toEqual([['F64', 'metrics'], ['', 'none']]);
    expect(mergeCapacities(metrics, [fabric({ sku: '' })]).map((c) => c.skuSource)).toEqual(['metrics', 'none']);
  });

  it('matches ids without regard to letter case', () => {
    expect(mergeCapacities([{ id: F8.toUpperCase(), name: 'a', sku: '', region: '', state: '' }], [fabric({ id: F8.toLowerCase() })])[0].sku).toBe('F8');
  });
});

describe('createLiveFlowServices', () => {
  const allowing = async () => ({ ok: true as const, allowance: EVERY_MODEL });

  it('loads the models, the capacities and Fabric’s sizes together', async () => {
    const { execute, seen } = model();
    const services = createLiveFlowServices({ executor: () => execute, fabricCapacities: async () => [fabric()], allowedModels: allowing, now: () => NOW });
    const result = await services.loadCatalog(new AbortController().signal, 'capacity-metrics');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.catalog.models.map((m) => m.name)).toEqual(['Contoso Retail (AI CU demo)']);
    expect(result.catalog.capacities.map((c) => [c.name, c.sku, c.skuSource])).toEqual([['capacity001', 'F8', 'fabric'], ['other', '', 'none']]);
    expect(seen).toHaveLength(2);
  });

  it('carries what the app may read with the catalog, as the app’s own function says it', async () => {
    const allowedModels = vi.fn(async () => ({ ok: true as const, allowance: { mode: 'list' as const, ids: new Set([MODEL.toLowerCase()]) } }));
    const services = createLiveFlowServices({ executor: () => model().execute, fabricCapacities: async () => null, allowedModels, now: () => NOW });
    const result = await services.loadCatalog(new AbortController().signal, 'capacity-metrics');
    expect(result.ok && result.catalog.allowance).toEqual({ mode: 'list', ids: new Set([MODEL.toLowerCase()]) });
    expect(allowedModels).toHaveBeenCalledTimes(1);
  });

  it('does not list models it cannot say the app may read: a failed read of the allow-list fails the catalog, with what to do', async () => {
    const failed = { ok: false as const, code: 'unavailable' as const, message: 'The app could not read which semantic models it may use.', remedy: 'Check the connection and try again.' };
    const services = createLiveFlowServices({ executor: () => model().execute, fabricCapacities: async () => null, allowedModels: async () => failed, now: () => NOW });
    expect(await services.loadCatalog(new AbortController().signal, 'capacity-metrics')).toEqual(failed);
  });

  it('says what is wrong with the source first, when both it and the allow-list cannot be read', async () => {
    const fail = new BaselineQueryError({ kind: 'unavailable', message: 'The sign-in has expired.', remedy: CREDENTIAL_REMEDY });
    const failed = { ok: false as const, code: 'unavailable' as const, message: 'The app could not read which semantic models it may use.', remedy: null };
    const services = createLiveFlowServices({ executor: () => model({ fail }).execute, fabricCapacities: async () => null, allowedModels: async () => failed, now: () => NOW });
    expect(await services.loadCatalog(new AbortController().signal, 'capacity-metrics')).toMatchObject({ ok: false, message: 'The sign-in has expired.' });
  });

  it('still lists models when Fabric cannot list capacities', async () => {
    const services = createLiveFlowServices({ executor: () => model().execute, fabricCapacities: async () => null, allowedModels: allowing, now: () => NOW });
    const result = await services.loadCatalog(new AbortController().signal, 'capacity-metrics');
    expect(result.ok && result.catalog.capacities[0].skuSource).toBe('metrics');
  });

  it('explains why the catalog could not be read', async () => {
    const fail = new BaselineQueryError({ kind: 'unavailable', message: 'The sign-in has expired.', remedy: CREDENTIAL_REMEDY });
    const services = createLiveFlowServices({ executor: () => model({ fail }).execute, fabricCapacities: async () => null, allowedModels: allowing, now: () => NOW });
    expect(await services.loadCatalog(new AbortController().signal, 'capacity-metrics')).toMatchObject({ ok: false, code: 'unavailable', remedy: CREDENTIAL_REMEDY });
  });

  it('finds the capacity of a model by its id, in lower case', async () => {
    const services = createLiveFlowServices({ executor: () => model().execute, fabricCapacities: async () => null, now: () => NOW });
    expect(await services.capacityOfModel(MODEL, 'capacity-metrics')).toBe(F8.toLowerCase());
    const none = createLiveFlowServices({ executor: () => model({ items: [] }).execute, fabricCapacities: async () => null, now: () => NOW });
    expect(await none.capacityOfModel(MODEL, 'capacity-metrics')).toBeNull();
  });

  it('looks a model up through Fabric IQ and hands back what it says', async () => {
    const call: FabricIqCall = vi.fn(async () => ({ ok: false as const, code: 'no-permission', message: 'The app identity cannot use Fabric IQ.' }));
    const services = createLiveFlowServices({ executor: () => model().execute, inspectCall: call, fabricCapacities: async () => null });
    const result = await services.findModel('Contoso');
    expect(call).toHaveBeenCalled();
    expect(result.ok).toBe(false);
  });

  it('reads the load of one capacity from the Capacity Metrics model, on the size it is given', async () => {
    const seen: string[] = [];
    const execute: DaxExecutor = async (query) => {
      seen.push(query);
      if (query.includes('Selected UTC Offset')) return table([{ '[SelectedUTCOffset]': '0' }]);
      return table([]);
    };
    const services = createLiveFlowServices({ executor: () => execute, fabricCapacities: async () => null, now: () => NOW });
    const result = await services.readLoad({ source: 'capacity-metrics', capacityId: F8, capacityName: 'capacity001', sku: 'F8', days: 7, utcOffsetHours: 1, signal: new AbortController().signal });
    // The model answers with no timepoints at all here: that is a "no data" failure, not an exception.
    expect(result.ok).toBe(false);
    expect(seen.some((q) => q.includes(`MPARAMETER 'CapacitiesList' = { "${F8}" }`))).toBe(true);
  });

  it('reads what the capacity already spends on questions, asking the models it is given about', async () => {
    const seen: string[] = [];
    const execute: DaxExecutor = async (query) => {
      seen.push(query);
      return table(query.includes('Selected UTC Offset') ? [{ '[SelectedUTCOffset]': '0' }] : []);
    };
    const services = createLiveFlowServices({ executor: () => execute, fabricCapacities: async () => null, now: () => NOW });
    const result = await services.readHistory({ source: 'capacity-metrics', capacityId: F8, modelIds: [MODEL.toLowerCase()], signal: new AbortController().signal });
    expect(result.ok && result.history.agent.operations).toBe(0);
    expect(seen.filter((q) => q.includes('Metrics By Item Operation And Hour'))).toHaveLength(2);
  });

  describe('with FUAM', () => {
    it('hands every read to the executor of the source it is given', async () => {
      const asked: string[] = [];
      const services = createLiveFlowServices({
        executor: (source) => {
          asked.push(source);
          return fuam().execute;
        },
        fabricCapacities: async () => null,
        allowedModels: allowing,
        now: () => NOW,
      });
      await services.loadCatalog(new AbortController().signal, 'fuam');
      await services.capacityOfModel(MODEL, 'fuam');
      await services.readLoad({ source: 'fuam', capacityId: F8, capacityName: 'capacity001', sku: 'F8', days: 7, utcOffsetHours: 0, signal: new AbortController().signal });
      await services.readHistory({ source: 'fuam', capacityId: F8, modelIds: [MODEL], signal: new AbortController().signal });
      expect(asked.every((source) => source === 'fuam')).toBe(true);
      expect(asked.length).toBeGreaterThanOrEqual(4);
    });

    it('loads the models and the capacities from FUAM, and nothing from the Capacity Metrics model', async () => {
      const { execute, seen } = fuam();
      const services = createLiveFlowServices({ executor: () => execute, fabricCapacities: async () => null, allowedModels: allowing, now: () => NOW });
      const result = await services.loadCatalog(new AbortController().signal, 'fuam');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.catalog.models.map((m) => m.name)).toEqual(['Contoso Retail (AI CU demo)']);
      expect(result.catalog.capacities.map((c) => [c.name, c.sku, c.skuSource])).toEqual([['capacity001', 'F8', 'metrics']]);
      expect(seen.some((q) => q.includes('active_items'))).toBe(true);
      expect(seen.some((q) => q.includes('Items[') || q.includes('MPARAMETER'))).toBe(false);
    });

    it('finds the capacity of a model in the items of FUAM', async () => {
      const { execute, seen } = fuam();
      const services = createLiveFlowServices({ executor: () => execute, fabricCapacities: async () => null, now: () => NOW });
      expect(await services.capacityOfModel(MODEL, 'fuam')).toBe(F8.toLowerCase());
      expect(seen[0]).toContain('active_items');
    });

    it('says FUAM has no readings when it has none for the capacity, and reads its daily totals for the costs', async () => {
      const { execute, seen } = fuam();
      const services = createLiveFlowServices({ executor: () => execute, fabricCapacities: async () => null, now: () => NOW });
      const load = await services.readLoad({ source: 'fuam', capacityId: F8, capacityName: 'capacity001', sku: 'F8', days: 7, utcOffsetHours: 0, signal: new AbortController().signal });
      expect(load).toMatchObject({ ok: false, code: 'no-data' });
      expect(!load.ok && load.message).toContain('FUAM');

      const history = await services.readHistory({ source: 'fuam', capacityId: F8, modelIds: [MODEL.toLowerCase()], signal: new AbortController().signal });
      expect(history.ok && history.history.agent.operations).toBe(0);
      expect(seen.filter((q) => q.includes('capacity_metrics_by_item_by_operation_by_day'))).toHaveLength(2);
      expect(seen.some((q) => q.includes('MPARAMETER'))).toBe(false);
    });
  });
});
