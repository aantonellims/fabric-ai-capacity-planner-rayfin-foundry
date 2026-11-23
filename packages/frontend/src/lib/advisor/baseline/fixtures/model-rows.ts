import type { Timepoint } from '../types';

/** A row as the models return it for the baseline query: fractions of the SKU, 1 meaning 100%. A blank is null. */
export interface ModelRow {
  Timepoint: string;
  bg: number | null;
  int: number | null;
  cu: number | null;
  delay: number | null;
  rej: number | null;
  bgRej: number | null;
}

const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 19);

/** Timepoints in percent as rows in the model's shape. */
export function toModelRows(points: Timepoint[]): ModelRow[] {
  return points.map((point) => ({
    Timepoint: iso(point.t),
    bg: point.backgroundPct / 100,
    int: point.interactivePct / 100,
    cu: point.skuCuSeconds,
    delay: point.throttlePct / 100,
    rej: 0,
    bgRej: 0,
  }));
}
