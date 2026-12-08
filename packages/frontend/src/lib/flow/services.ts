/**
 * What the model-first flow needs from outside the app, in one place: the models and capacities the admin can
 * see, the existing load of a capacity, what it already spends on questions, and a way to find a model the list
 * does not have. Everything is read through the source the admin chose (FUAM, or the Capacity Metrics model, which
 * Microsoft does not support for this) as the signed-in user, except the size of a capacity (Fabric's own answer,
 * which is preferred) and the lookup of a model by link (Fabric IQ).
 *
 * Tests replace the whole object, so the flow's rules are tested without a network.
 */
import {
  fetchCapacityBaseline,
  listMetricsCapacities,
  type BaselineFailure,
  type BaselineFetchResult,
  type BaselineSourceId,
  type MetricsCapacity,
} from '@/lib/advisor/baseline';
import type { FindModelsResult } from '@/lib/advisor/contracts';
import { findModels } from '@/lib/advisor/fabric-iq';
import { readSecurity, type SecurityReading } from '@/lib/advisor/fabric-iq/security';
import { capacityOfItem, defaultLiveDeps, type FabricCapacity, type LiveDeps } from '@/lib/advisor/services-live';

import { readCostHistory, type CostHistory } from './history';
import { listModels, type ModelChoice } from './models';
import type { ModelAllowance } from './allowance';

/** A capacity as the admin sees it: the source's name and state, with Fabric's own size when known. */
export interface CapacityInfo {
  /** In lower case. */
  id: string;
  name: string;
  state: string;
  region: string;
  /** For example "F8". Empty when neither Fabric nor the source said. */
  sku: string;
  /** Fabric's answer is preferred: the source keeps the size a capacity had when it was last seen. */
  skuSource: 'fabric' | 'metrics' | 'none';
}

export interface Catalog {
  models: ModelChoice[];
  capacities: CapacityInfo[];
  /** Which models the app may read (its allow-list). The flow lists only those; step 1 says when the app may read none. */
  allowance: ModelAllowance;
}

export interface LoadRequest {
  /** Where the load is read from. */
  source: BaselineSourceId;
  capacityId: string;
  capacityName: string;
  /** The size the percentages are relative to, for example "F8". */
  sku: string;
  days: number;
  utcOffsetHours: number;
  signal: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export interface HistoryRequest {
  source: BaselineSourceId;
  capacityId: string;
  modelIds: string[];
  signal: AbortSignal;
}

export interface SecurityRequest {
  modelId: string;
  /** Empty when the model was found by an id alone: Power BI cannot be asked then. */
  workspaceId: string;
  signal?: AbortSignal;
}

export interface FlowServices {
  loadCatalog(signal: AbortSignal, source: BaselineSourceId): Promise<{ ok: true; catalog: Catalog } | BaselineFailure>;
  /** A model by name, pasted link or id, for one the list does not have. */
  findModel(query: string): Promise<FindModelsResult>;
  /** The capacity a model runs on (lower case id), or null when the source does not list it. */
  capacityOfModel(modelId: string, source: BaselineSourceId): Promise<string | null>;
  readLoad(request: LoadRequest): Promise<BaselineFetchResult>;
  readHistory(request: HistoryRequest): Promise<{ ok: true; history: CostHistory } | BaselineFailure>;
  /** Whether Power BI says the model defines row-level security roles. It never rejects: an unknown answer says why. */
  readSecurity(request: SecurityRequest): Promise<SecurityReading>;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The capacities of the source with Fabric's own size where Fabric listed them. */
export function mergeCapacities(metrics: MetricsCapacity[], fabric: FabricCapacity[] | null): CapacityInfo[] {
  return metrics.map((capacity) => {
    const reported = fabric?.find((c) => same(c.id, capacity.id))?.sku.trim() ?? '';
    const sku = reported !== '' ? reported : capacity.sku.trim();
    return {
      id: capacity.id.toLowerCase(),
      name: capacity.name,
      state: capacity.state,
      region: capacity.region,
      sku,
      skuSource: reported !== '' ? 'fabric' : sku !== '' ? 'metrics' : 'none',
    };
  });
}

export function createLiveFlowServices(overrides: Partial<LiveDeps> = {}): FlowServices {
  const deps: LiveDeps = { ...defaultLiveDeps(), ...overrides };

  return {
    async loadCatalog(signal, source) {
      const run = deps.executor(source);
      const [models, capacities, fabric, allowance] = await Promise.all([
        listModels(run, signal, source),
        listMetricsCapacities(run, source, signal),
        deps.fabricCapacities(),
        deps.allowedModels(),
      ]);
      if (!models.ok) return models;
      if (!capacities.ok) return capacities;
      if (!allowance.ok) return allowance;
      return { ok: true, catalog: { models: models.models, capacities: mergeCapacities(capacities.capacities, fabric), allowance: allowance.allowance } };
    },

    findModel: (query) => findModels(deps.inspectCall, { query }),

    async capacityOfModel(modelId, source) {
      return (await capacityOfItem(deps.executor(source), modelId, source))?.toLowerCase() ?? null;
    },

    readLoad: (request) =>
      fetchCapacityBaseline(
        {
          source: request.source,
          capacityId: request.capacityId,
          capacityName: request.capacityName,
          days: request.days,
          utcOffsetHours: request.utcOffsetHours,
          currentSku: request.sku,
          now: deps.now(),
          signal: request.signal,
          onProgress: request.onProgress,
        },
        deps.executor(request.source)
      ),

    readHistory: (request) =>
      readCostHistory({
        source: request.source,
        execute: deps.executor(request.source),
        capacityId: request.capacityId,
        modelIds: request.modelIds,
        now: deps.now(),
        signal: request.signal,
      }),

    readSecurity: async (request) => {
      try {
        return await readSecurity(deps.inspectCall, request.modelId, request.workspaceId === '' ? null : request.workspaceId, request.signal);
      } catch {
        return { rls: null, reason: 'Power BI did not answer.', aborted: request.signal?.aborted ?? false };
      }
    },
  };
}
