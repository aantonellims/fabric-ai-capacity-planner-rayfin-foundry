import type { CapacityBaseline } from '@/lib/advisor/contracts';

/** One query result: `columns` are the names used as keys in `rows`, for example `[Timepoint]` or `Capacities[SKU]`. */
export type DaxTable = { columns: string[]; rows: Record<string, unknown>[] };

/** Runs one DAX query against a semantic model. Rejects when the query cannot be answered. */
export type DaxExecutor = (query: string, signal?: AbortSignal) => Promise<DaxTable>;

export type BaselineSourceId = 'capacity-metrics' | 'fuam';

export interface MetricsCapacity {
  id: string;
  name: string;
  sku: string;
  region: string;
  state: string;
}

export interface BaselineFetchOptions {
  source: BaselineSourceId;
  capacityId: string;
  capacityName?: string;
  /** 1 to 28. */
  days: number;
  /** Local hour = UTC hour + offset. */
  utcOffsetHours: number;
  /** F-SKU name the percentages must be relative to, for example "F8". */
  currentSku: string;
  now?: Date;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export type BaselineFailure = {
  ok: false;
  code: 'unavailable' | 'no-permission' | 'stale' | 'no-data' | 'error';
  message: string;
  remedy: string | null;
};

export type BaselineFetchResult = { ok: true; baseline: CapacityBaseline } | BaselineFailure;

/** One 30-second reading of a capacity, already in percent. */
export interface Timepoint {
  /** UTC milliseconds, aligned to the 30-second grid. */
  t: number;
  /** Billable background utilization, percent of the SKU at sampling time (can exceed 100). */
  backgroundPct: number;
  /** Billable interactive utilization, same scale. */
  interactivePct: number;
  /** CU seconds one timepoint holds for the SKU at sampling time (CUs x 30). Null when unknown. */
  skuCuSeconds: number | null;
  /** Largest throttling indicator in percent of its threshold. 100 and above means requests were delayed. */
  throttlePct: number;
  /** Interactive rejection in percent of its threshold. 100 and above means new interactive requests were rejected. */
  rejectionPct: number;
}
