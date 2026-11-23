import type { DaxTable, MetricsCapacity, Timepoint } from './types';

/**
 * Both models report utilization as fractions of the SKU, so 1 is 100%. Checked on FUAM, where the daily CU
 * seconds of a capacity equal the sum of fraction x SKU CU seconds over its timepoints (and are 100 times that
 * in the percent reading), and on the Capacity Metrics model itself on 2026-11-14: over two whole days the sum
 * of (bg + int) x cu matched the sum of the model's hourly CU seconds to within 0.4% and 1.2%.
 */
export const PERCENT_PER_FRACTION = 100;

export const TIMEPOINT_MS = 30_000;

/** `Table[Column]`, `[Column]` and `Column` all become `column`, so both row shapes read the same way. */
export function fieldName(key: string): string {
  const open = key.lastIndexOf('[');
  const close = key.lastIndexOf(']');
  const bare = open >= 0 && close > open ? key.slice(open + 1, close) : key;
  return bare.trim().toLowerCase();
}

type Fields = Map<string, unknown>;

/** A result row by lower-cased field name, whichever of `Table[Column]`, `[Column]` or `Column` its keys use. */
export function fieldsOf(row: Record<string, unknown>): Fields {
  const fields: Fields = new Map();
  for (const [key, value] of Object.entries(row)) {
    const name = fieldName(key);
    if (!fields.has(name)) fields.set(name, value);
  }
  return fields;
}

export function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * A date-time as milliseconds, reading the clock it was written on as UTC. The models return it without a
 * zone. FUAM stores UTC. The Capacity Metrics model writes its own clock, UTC plus its offset, which the
 * caller takes off (see `parseTimepoints`).
 */
export function toTimeMs(value: unknown): number | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) && value > 1e11 ? value : null;
  if (typeof value !== 'string') return null;
  let text = value.trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  if (text === '') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) text += 'T00:00:00';
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) text += 'Z';
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function firstText(fields: Fields, names: string[], skip: (candidate: string) => boolean = () => false): string {
  for (const name of names) {
    const candidate = text(fields.get(name));
    if (candidate !== '' && !skip(candidate)) return candidate;
  }
  return '';
}

/**
 * Rows of a timepoint query: aliases Timepoint, bg, int, cu, delay (FUAM adds rej, bgRej). Rows without a
 * readable timepoint are dropped. A blank value means no use, except the SKU size, which stays unknown.
 * `modelOffsetHours` is how far the model's clock runs ahead of UTC (Capacity Metrics only): it is taken off,
 * so every timepoint comes back in UTC.
 */
export function parseTimepoints(table: DaxTable, modelOffsetHours = 0): Timepoint[] {
  const offsetMs = Math.round(modelOffsetHours * 60) * 60_000;
  const out: Timepoint[] = [];
  for (const row of table.rows) {
    const fields = fieldsOf(row);
    const time = toTimeMs(fields.get('timepoint'));
    if (time === null) continue;
    const sku = toNumber(fields.get('cu'));
    const rejection = toNumber(fields.get('rej')) ?? 0;
    const throttle = Math.max(toNumber(fields.get('delay')) ?? 0, rejection, toNumber(fields.get('bgrej')) ?? 0);
    out.push({
      t: Math.floor((time - offsetMs) / TIMEPOINT_MS) * TIMEPOINT_MS,
      backgroundPct: Math.max(0, (toNumber(fields.get('bg')) ?? 0) * PERCENT_PER_FRACTION),
      interactivePct: Math.max(0, (toNumber(fields.get('int')) ?? 0) * PERCENT_PER_FRACTION),
      skuCuSeconds: sku !== null && sku > 0 ? sku : null,
      throttlePct: Math.max(0, throttle * PERCENT_PER_FRACTION),
      rejectionPct: Math.max(0, rejection * PERCENT_PER_FRACTION),
    });
  }
  return out;
}

/**
 * The capacity dimension of either model. FUAM marks removed capacities with `fuam_deleted`. The Capacity
 * Metrics model has `Region without default` next to a `Region` that says "Default" for some capacities.
 */
export function parseCapacities(table: DaxTable): MetricsCapacity[] {
  const byId = new Map<string, MetricsCapacity>();
  for (const row of table.rows) {
    const fields = fieldsOf(row);
    if (fields.get('fuam_deleted') === true) continue;
    const id = firstText(fields, ['capacity id', 'capacityid', 'id']);
    if (id === '' || byId.has(id.toLowerCase())) continue;
    byId.set(id.toLowerCase(), {
      id,
      name: firstText(fields, ['capacity name', 'displayname', 'name']) || id,
      sku: firstText(fields, ['sku']),
      region: firstText(fields, ['region without default', 'region'], (value) => value.toLowerCase() === 'default'),
      state: firstText(fields, ['state']),
    });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
}

/** FUAM newest-timepoint query: UTC milliseconds, or null when the capacity has no rows. */
export function parseNewestTimepoint(table: DaxTable): number | null {
  const row = table.rows[0];
  if (!row) return null;
  const time = toTimeMs(fieldsOf(row).get('newest'));
  return time === null ? null : Math.floor(time / TIMEPOINT_MS) * TIMEPOINT_MS;
}

/**
 * The UTC offset of the Capacity Metrics model, in hours (-12 to 14, halves and quarters allowed), or null
 * when the answer is missing or not a number in that range.
 */
export function parseModelOffset(table: DaxTable): number | null {
  const row = table.rows[0];
  if (!row) return null;
  const fields = fieldsOf(row);
  const hours = toNumber(fields.get('selectedutcoffset') ?? fields.get('utc offset'));
  return hours !== null && hours >= -12 && hours <= 14 ? hours : null;
}

/** Capacity Metrics calendar probe: the date the model's calendar ends, as `YYYY-MM-DD`, or null. */
export function parseCalendarEnd(table: DaxTable): string | null {
  const row = table.rows[0];
  if (!row) return null;
  const fields = fieldsOf(row);
  const time = toTimeMs(fields.get('lastdate')) ?? toTimeMs(fields.get('lasttimepoint'));
  return time === null ? null : new Date(time).toISOString().slice(0, 10);
}
