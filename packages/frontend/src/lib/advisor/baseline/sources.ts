import { SKUS, type Sku } from '@/lib/planner/constants';

import type { BaselineSourceId } from './types';

/**
 * FUAM is the default source. Microsoft supports the Capacity Metrics model only for the reports of the app
 * itself, so reading it from here is an unsupported use: it stays available, but only when the admin chooses it.
 */
export const DEFAULT_SOURCE: BaselineSourceId = 'fuam';

export const BASELINE_SOURCES: readonly BaselineSourceId[] = ['fuam', 'capacity-metrics'];

/** Short names for the two places the load can be read from. */
export const SOURCE_LABELS: Record<BaselineSourceId, string> = {
  fuam: 'FUAM',
  'capacity-metrics': 'Capacity Metrics app',
};

/** What the admin is offered when choosing: the supported source first, the other one saying what it is. */
export const SOURCE_CHOICE_LABELS: Record<BaselineSourceId, string> = {
  fuam: 'FUAM (recommended)',
  'capacity-metrics': 'Capacity Metrics app (not supported)',
};

/** Connector names declared in rayfin/rayfin.yml. */
export const SOURCE_CONNECTORS: Record<BaselineSourceId, 'capacitymetrics' | 'fuamcore'> = {
  'capacity-metrics': 'capacitymetrics',
  fuam: 'fuamcore',
};

/** The source as a name in a sentence. `capital` is for the start of one: “The Capacity Metrics app”. */
export function sourceName(source: BaselineSourceId, capital = false): string {
  if (source === 'fuam') return 'FUAM';
  return capital ? 'The Capacity Metrics app' : 'the Capacity Metrics app';
}

/** What is said wherever the Capacity Metrics model is the source: the read is not a supported use. */
export const UNSUPPORTED_NOTICE =
  'Not supported by Microsoft. It supports the Capacity Metrics model only for the reports of the app itself, so this read is unsupported and can break on an app update.';

/** The model's name as a sentence part, for messages. */
export function modelLabel(source: BaselineSourceId): string {
  return source === 'fuam' ? 'the FUAM model' : 'the Capacity Metrics model';
}

/** A planner SKU by name, or null. Unlike `getSku`, an unknown name never falls back to F64. */
export function skuByName(name: string): Sku | null {
  const wanted = name.trim().toUpperCase();
  return SKUS.find((sku) => sku.name === wanted) ?? null;
}

/**
 * The planner SKU for a name Fabric reports: an F SKU, or a Power BI Premium SKU with the same capacity
 * units (P1 is F64). Null for sizes the planner does not model, such as PPU or trial capacities.
 */
export function toFabricSku(name: string): Sku | null {
  const wanted = name.trim().toUpperCase();
  return skuByName(wanted) ?? SKUS.find((sku) => sku.premium === wanted) ?? null;
}
