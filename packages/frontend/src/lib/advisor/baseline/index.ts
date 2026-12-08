/**
 * Existing load of a Fabric capacity, read from FUAM (the default) or from the Capacity Metrics app model (not
 * supported by Microsoft, only when the admin chooses it) and converted to hourly utilization of the SKU being
 * planned. See `fetchCapacityBaseline` for the rules.
 */
export type {
  BaselineFailure,
  BaselineFetchOptions,
  BaselineFetchResult,
  BaselineSourceId,
  DaxExecutor,
  DaxTable,
  MetricsCapacity,
} from './types';

export { connectorExecutor } from './executor';
export { resolveCapacity, type CapacityChoice } from './capacity';
export { fetchCapacityBaseline, listMetricsCapacities, readModelOffset } from './fetch';
export { fieldsOf, toNumber, toTimeMs } from './parse';
export { toBaselineToolResult, toPlannerBaseline, baselineCaveat, describeAge, type BaselineMode } from './mapping';
export {
  DEFAULT_DAY_CHOICE,
  MATERIAL_SPIKE_SHARE_PCT,
  THIN_DAYS,
  WEEKDAY_SHORT,
  busiestDay,
  calendarOf,
  chosenDates,
  dateLabel,
  daysOfRule,
  describeDates,
  loadProfile,
  missingDates,
  monthDay,
  readDays,
  readingSpikes,
  sameDates,
  weekdayOf,
  type DayChoice,
  type DayRule,
  type LoadProfile,
  type ReadDay,
  type SpikeMode,
  type SpikeReport,
  type Weekday,
} from './days';
export { BASELINE_SOURCES, DEFAULT_SOURCE, SOURCE_CHOICE_LABELS, SOURCE_LABELS, UNSUPPORTED_NOTICE, modelLabel, skuByName, sourceName, toFabricSku } from './sources';
export { MAX_DAYS, MIN_DAYS, STALE_AFTER_HOURS } from './aggregate';
export { BaselineQueryError, CREDENTIAL_REMEDY, classifyError } from './errors';
