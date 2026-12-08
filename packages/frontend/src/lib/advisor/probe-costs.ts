/**
 * Reading what the approved probe queries cost, from the Fabric Capacity Metrics semantic model.
 *
 * (When the app is connected to the Capacity Events accelerator the cost is read from its events instead, one operation
 * per query: see `probe-events.ts`, which reuses `fromOperations` below. This file is the Capacity Metrics path.)
 *
 * The probes run on the admin's semantic model; the capacity time they use is read back from the
 * Capacity Metrics model, which lags the real load by 15 to 60 minutes. Two sources are supported:
 *
 * - Hour rows ('Metrics By Item Operation And Hour'): the primary basis. Per item, operation and
 *   hour, so the cost of the probes is the CU of the probe hour(s) minus the usual CU of other hours.
 * - Operation rows ('Timepoint Interactive Detail'): one row per query. More precise, but that table
 *   often returns no rows outside the Capacity Metrics report's drill-through, so it is optional.
 *
 * Every figure is computed here from rows the model returned. Nothing is guessed except the spread
 * of hour rows, which is labelled as an estimate.
 */
import { COMPLEXITIES, QueryTierSchema, type ClassCost, type PatternCost, type ProbeCostResult, type QueryTier, type TierCost } from './contracts';
import type { ProbeExecution, ProbePlan } from './probes';

/* ----------------------------------------------------------------------------------------- *
 * Queries
 * ----------------------------------------------------------------------------------------- */

const MAX_ID_LENGTH = 200;
const HOUR_TABLE = `'Metrics By Item Operation And Hour'`;
const DETAIL_TABLE = `'Timepoint Interactive Detail'`;
const HEAVY_TABLE = `'Item History Operation Detail'`;
const NO_USER_TABLE = `'Item History Operation'`;

/**
 * An id as a DAX string literal. Quotes are doubled, so whatever the id holds it cannot end the
 * string and add to the query; control characters are refused.
 */
function stringLiteral(value: string, what: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '' || text.length > MAX_ID_LENGTH || [...text].some((ch) => (ch.codePointAt(0) ?? 0) < 0x20 || ch === '\u007f')) {
    throw new RangeError(`${what} must be a short text without control characters`);
  }
  return `"${text.replace(/"/g, '""')}"`;
}

function utcLiteral(date: Date): string {
  const [y, m, d, h, min, s] = [
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
  ];
  return `DATE(${y}, ${m}, ${d}) + TIME(${h}, ${min}, ${s})`;
}

function timeWindow(table: string, column: string, fromUtc: Date, toUtc: Date): string[] {
  if (!Number.isFinite(fromUtc.getTime()) || !Number.isFinite(toUtc.getTime())) {
    throw new RangeError('The time window needs valid dates');
  }
  if (fromUtc.getTime() > toUtc.getTime()) throw new RangeError('The time window ends before it starts');
  return [`${table}[${column}] >= ${utcLiteral(fromUtc)}`, `${table}[${column}] < ${utcLiteral(toUtc)}`];
}

/** Whole minutes of an offset in hours, as milliseconds. */
const offsetMs = (hours: number): number => Math.round((Number.isFinite(hours) ? hours : 0) * 60) * 60_000;

/**
 * A UTC moment on the model's clock (UTC plus its offset). `utcLiteral` reads the calendar fields of what it is
 * given, so a shifted date prints as the model's clock reading.
 */
const onModelClock = (utc: Date, modelOffsetHours: number): Date => new Date(utc.getTime() + offsetMs(modelOffsetHours));

/**
 * One row per item, operation and hour of one capacity. The capacity goes in as a single value of
 * the model's `CapacitiesList` M parameter: a list of several capacities can fail with a
 * data-location error.
 *
 * Run end to end on 2026-11-14 against the live Capacity Metrics model (app version 1044): it returns the
 * capacity's hourly rows, including the refresh and the queries of the demo model, with CU seconds, operation
 * counts and durations. The model writes its own clock, UTC plus its offset (`modelOffsetHours`): the window
 * is moved onto that clock here and `parseHourRows` takes it off again.
 */
export function buildHourQuery(opts: {
  capacityId: string;
  fromUtc: Date;
  toUtc: Date;
  itemId?: string;
  /**
   * Several items at once. The hourly table is a DirectQuery table whose ids are compared exactly (read on
   * 2026-11-14: an id in lower case found no rows where the same id in upper case found them), so each id is asked
   * for in both spellings.
   */
  itemIds?: readonly string[];
  /** Only rows of these operations, for example `Query`. Names are matched without regard to letter case. */
  operations?: readonly string[];
  modelOffsetHours?: number;
}): string {
  const capacity = stringLiteral(opts.capacityId, 'capacityId');
  const t = HOUR_TABLE;
  const offset = opts.modelOffsetHours ?? 0;
  const conditions = timeWindow(t, 'Datetime', onModelClock(opts.fromUtc, offset), onModelClock(opts.toUtc, offset));
  if (opts.itemId !== undefined) conditions.push(`${t}[Item Id] = ${stringLiteral(opts.itemId, 'itemId')}`);
  if (opts.itemIds !== undefined) {
    if (opts.itemIds.length === 0) throw new RangeError('itemIds needs at least one id');
    const spellings = [...new Set(opts.itemIds.flatMap((id) => [id.trim().toUpperCase(), id.trim().toLowerCase()]))];
    conditions.push(`${t}[Item Id] IN { ${spellings.map((id) => stringLiteral(id, 'itemId')).join(', ')} }`);
  }
  if (opts.operations !== undefined) {
    if (opts.operations.length === 0) throw new RangeError('operations needs at least one name');
    conditions.push(`${t}[Operation name] IN { ${opts.operations.map((name) => stringLiteral(name, 'operation')).join(', ')} }`);
  }

  return [
    'DEFINE',
    `  MPARAMETER 'CapacitiesList' = { ${capacity} }`,
    'EVALUATE',
    '  SELECTCOLUMNS(',
    '    FILTER(',
    `      ${t},`,
    `      ${conditions.join('\n        && ')}`,
    '    ),',
    `    "itemId", ${t}[Item Id],`,
    // The names come from the import table Items. LOOKUPVALUE works across the DirectQuery/Import
    // boundary, where RELATED does not follow a limited relationship.
    `    "itemName", LOOKUPVALUE(Items[Item name], Items[Unique key], ${t}[Unique key]),`,
    `    "operation", ${t}[Operation name],`,
    `    "hourStartUtc", ${t}[Datetime],`,
    `    "cuSeconds", ${t}[CU (s)],`,
    `    "operations", ${t}[Operations],`,
    `    "durationSeconds", ${t}[Duration (s)],`,
    `    "p50DurationMs", ${t}[Percentile duration (ms) 50],`,
    `    "p90DurationMs", ${t}[Percentile duration (ms) 90],`,
    `    "avgDurationMs", ${t}[Avg duration (ms)]`,
    '  )',
    'ORDER BY [hourStartUtc], [itemId], [operation]',
  ].join('\n');
}

/**
 * One row per interactive operation of one capacity: the optional, more precise source.
 *
 * Run on 2026-11-14 against the live model: it executes, but returned no rows for a window in which the hourly
 * table shows operations, because that DirectQuery detail table follows the report's own timepoint selection.
 * An empty result means "operation evidence unavailable", never "no operations": use the hour rows then.
 * Times are moved onto the model's clock like those of `buildHourQuery`.
 */
export function buildOperationsQuery(opts: {
  capacityId: string;
  fromUtc: Date;
  toUtc: Date;
  modelOffsetHours?: number;
}): string {
  const capacity = stringLiteral(opts.capacityId, 'capacityId');
  const t = DETAIL_TABLE;
  const offset = opts.modelOffsetHours ?? 0;
  const conditions = timeWindow(t, 'Operation start time', onModelClock(opts.fromUtc, offset), onModelClock(opts.toUtc, offset));

  return [
    'DEFINE',
    `  MPARAMETER 'CapacitiesList' = { ${capacity} }`,
    'EVALUATE',
    '  SELECTCOLUMNS(',
    '    FILTER(',
    `      ${t},`,
    `      ${conditions.join('\n        && ')}`,
    '    ),',
    `    "itemName", ${t}[Item],`,
    `    "operation", ${t}[Operation],`,
    `    "start", ${t}[Operation start time],`,
    `    "end", ${t}[Operation end time],`,
    `    "cuSeconds", ${t}[Total CU (s)],`,
    `    "status", ${t}[Status]`,
    '  )',
    'ORDER BY [start]',
  ].join('\n');
}

/** The most operations `buildHeavyQuery` asks for. A busier model than this is cut at the costliest ones. */
export const HEAVY_ROW_LIMIT = 2_000;

/**
 * The first whole day on the model's clock that a window starting at `fromUtc` holds, as `YYYY-MM-DD`: the day of
 * the window's start when it starts at midnight, the next day otherwise. The daily item history counts a whole
 * day, so a day the window only enters part of is left out, rather than count operations from before it.
 */
export function firstWholeDay(fromUtc: Date, modelOffsetHours = 0): string {
  if (!Number.isFinite(fromUtc.getTime())) throw new RangeError('The window needs a valid start');
  const local = onModelClock(fromUtc, modelOffsetHours);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const first = local.getTime() === midnight ? midnight : midnight + 24 * 3_600_000;
  return new Date(first).toISOString().slice(0, 10);
}

/**
 * The days of the item history that count queries with no user (the app does not record why: answers from a cache
 * or work the service started). One row per item, day, operation and user: the app's daily item history
 * (the key joins the capacity, workspace and item ids, the item kind, the operation, the user and the utilization
 * type, so a `Query` with no user is a key that ends in `DatasetQueryInteractive`). Read on 2026-11-15 against a
 * live model: of 9,774 rows and 643,045 operations on a test capacity in two weeks, four such rows, one of them 692
 * queries of one model on one evening that cost 0 CU seconds, which the hourly table counts as queries like any
 * other. The items are asked for by a search on the key, in both letter cases, as `buildHeavyQuery` does, so the
 * answer is a handful of rows however large the capacity is; `fromDay` is the first whole day on the model's clock
 * (`firstWholeDay`).
 */
export function buildNoUserQuery(opts: { capacityId: string; itemIds: readonly string[]; fromDay: string }): string {
  const capacity = stringLiteral(opts.capacityId, 'capacityId');
  if (opts.itemIds.length === 0) throw new RangeError('itemIds needs at least one id');
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(opts.fromDay);
  if (!day) throw new RangeError('fromDay must read YYYY-MM-DD');
  const t = NO_USER_TABLE;
  const key = `${t}[ItemHistoryUniquKey]`;
  const ids = [...new Set(opts.itemIds.flatMap((id) => [id.trim().toUpperCase(), id.trim().toLowerCase()]))];
  return [
    'DEFINE',
    `  MPARAMETER 'CapacitiesList' = { ${capacity} }`,
    'EVALUATE',
    '  SELECTCOLUMNS(',
    '    FILTER(',
    `      ${t},`,
    `      ${t}[Day] >= DATE(${Number(day[1])}, ${Number(day[2])}, ${Number(day[3])})`,
    `        && ( RIGHT(${key}, 23) = "DatasetQueryInteractive" || RIGHT(${key}, 22) = "DatasetQueryBackground" )`,
    `        && ( ${ids.map((id) => `SEARCH(${stringLiteral(id, 'itemId')}, ${key}, 1, 0) > 0`).join(' || ')} )`,
    '    ),',
    `    "key", ${key},`,
    `    "day", ${t}[Day],`,
    `    "operations", ${t}[Operations],`,
    `    "cuSeconds", ${t}[CU (s)]`,
    '  )',
  ].join('\n');
}

/**
 * The costly operations of some items, one row each: what the app's item history page lists below its hourly
 * totals. Read on 2026-11-15 against the live model (app version 1044), it holds operations of 2.7 CU seconds and
 * more (the cheapest of 150,000 rows of one capacity was 2.75), with the exact cost, start time and duration of
 * each. It leaves out the many cheap queries, and the DirectQuery source stops at 150,000 rows, so it says how
 * costly the heaviest queries are, never how many queries there were: the hourly rows say that.
 *
 * The row's key joins the capacity, workspace and item ids, the item kind, the operation, the user and the
 * utilization type: the items are asked for by a search on it, in both letter cases (the source compares
 * exactly, as the hourly table does: read on 2026-11-15, a search for the lower-case id found nothing in keys
 * that hold it in upper case), and `parseHeavyRows` reads the key back.
 * Times are moved onto the model's clock like those of `buildHourQuery`.
 */
export function buildHeavyQuery(opts: {
  capacityId: string;
  itemIds: readonly string[];
  fromUtc: Date;
  toUtc: Date;
  modelOffsetHours?: number;
}): string {
  const capacity = stringLiteral(opts.capacityId, 'capacityId');
  if (opts.itemIds.length === 0) throw new RangeError('itemIds needs at least one id');
  const t = HEAVY_TABLE;
  const offset = opts.modelOffsetHours ?? 0;
  const conditions = timeWindow(t, 'OperationStartTime', onModelClock(opts.fromUtc, offset), onModelClock(opts.toUtc, offset));
  const ids = [...new Set(opts.itemIds.flatMap((id) => [id.trim().toUpperCase(), id.trim().toLowerCase()]))];
  conditions.push(`( ${ids.map((id) => `SEARCH(${stringLiteral(id, 'itemId')}, ${t}[ItemHistoryUniquKey], 1, 0) > 0`).join(' || ')} )`);

  return [
    'DEFINE',
    `  MPARAMETER 'CapacitiesList' = { ${capacity} }`,
    'EVALUATE',
    `  TOPN(${HEAVY_ROW_LIMIT},`,
    '    SELECTCOLUMNS(',
    '      FILTER(',
    `        ${t},`,
    `        ${conditions.join('\n          && ')}`,
    '      ),',
    `      "key", ${t}[ItemHistoryUniquKey],`,
    `      "startUtc", ${t}[OperationStartTime],`,
    `      "cuSeconds", ${t}[CU (s)],`,
    `      "durationSeconds", ${t}[Duration (s)],`,
    `      "status", ${t}[Status]`,
    '    ),',
    '    [cuSeconds], DESC',
    '  )',
    'ORDER BY [cuSeconds] DESC',
  ].join('\n');
}

/* ----------------------------------------------------------------------------------------- *
 * Rows
 * ----------------------------------------------------------------------------------------- */

export interface OperationRow {
  itemName: string;
  operation: string;
  /** ISO 8601. A time without a zone is read as UTC. */
  start: string;
  end: string;
  cuSeconds: number;
  status: string;
}

export interface HeavyRow {
  /** Item Id of the semantic model, in lower case. */
  itemId: string;
  /** Start of the query, ISO 8601, UTC. */
  startUtc: string;
  cuSeconds: number;
  durationSeconds: number;
  status: string;
  /** Who ran it: a user name, `Power BI Service` for work the service started (loading an idle model), empty when no user is recorded. */
  user?: string;
}

export interface NoUserRow {
  /** Item Id of the semantic model, in lower case. */
  itemId: string;
  /** The day on the model's clock, `YYYY-MM-DD`. */
  day: string;
  operations: number;
  cuSeconds: number;
}

/**
 * How the operations of a row ended. FUAM keeps the five counts for each item, operation and day; the Capacity
 * Metrics app's hourly table has no such counts. An operation that was rejected (the capacity was throttling) or
 * invalid never started, so it cost nothing.
 */
export interface RowOutcomes {
  success: number;
  failed: number;
  cancelled: number;
  rejected: number;
  invalid: number;
}

export interface HourRow {
  /** Item Id of the Capacity Metrics model: the semantic model's artifact id, in any letter case. */
  itemId: string;
  itemName?: string;
  operation: string;
  /** Start of the hour, ISO 8601. A time without a zone is read as UTC. */
  hourStartUtc: string;
  cuSeconds: number;
  operations: number;
  durationSeconds: number;
  p50DurationMs: number;
  p90DurationMs: number;
  avgDurationMs: number;
  /** How the operations ended, when the source says (FUAM, by day). */
  outcomes?: RowOutcomes;
  /** Distinct users of the operations of the row (FUAM, by day). */
  users?: number;
}

export interface ProbeCostData {
  operations?: OperationRow[];
  /**
   * Hour rows of the model's item that cover the hour(s) the probes ran in. Rows of other hours in
   * the list are ignored, so the rows read for `probeWindow` can be passed whole.
   */
  hours?: HourRow[];
  /**
   * Hour rows of the same item from hours without probes: how much its other queries usually cost per
   * operation. Rows from the probe hours themselves are ignored, so the same rows can be passed as `hours`.
   */
  controlHours?: HourRow[];
  /**
   * The costly operations of the model around the probe run (`buildHeavyQuery`, `parseHeavyRows`). The service loads a
   * model that has been idle before it answers the first probe: that one-off, listed under the user `Power BI Service`
   * and costing several CU seconds, is in the probe hour's total but is not what a query costs, so it is taken out.
   */
  heavy?: HeavyRow[];
}

/** The name the Capacity Metrics app gives the service itself as the user of an operation it started. */
const SERVICE_USER = /^power bi service$/i;

const ZONE = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Milliseconds since the epoch, NaN when unreadable. A time without a zone is UTC, whatever the machine's. */
function utcMs(value: unknown): number {
  if (typeof value !== 'string') return Number.NaN;
  const text = value.trim().replace(' ', 'T');
  if (DATE_ONLY.test(text)) return Date.parse(`${text}T00:00:00Z`);
  return Date.parse(ZONE.test(text) ? text : `${text}Z`);
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return Number.NaN;
}

/** A value of a result row by its alias, with or without the brackets the REST API puts around it. */
function field(row: Record<string, unknown>, alias: string): unknown {
  const wanted = alias.toLowerCase();
  for (const [key, value] of Object.entries(row)) {
    const inner = /\[([^\]]*)\]$/.exec(key)?.[1] ?? key;
    if (inner.toLowerCase() === wanted) return value;
  }
  return undefined;
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Rows of `buildHourQuery`. Rows that cannot be read are left out. `modelOffsetHours` is how far the model's
 * clock runs ahead of UTC: it is taken off, so `hourStartUtc` is UTC.
 */
export function parseHourRows(rows: Record<string, unknown>[], modelOffsetHours = 0): HourRow[] {
  const shift = offsetMs(modelOffsetHours);
  const result: HourRow[] = [];
  for (const row of rows) {
    const itemId = text(field(row, 'itemId'));
    const operation = text(field(row, 'operation'));
    const hour = utcMs(field(row, 'hourStartUtc')) - shift;
    const cu = toNumber(field(row, 'cuSeconds'));
    if (!itemId || !operation || !Number.isFinite(hour) || !Number.isFinite(cu) || cu < 0) continue;
    const itemName = text(field(row, 'itemName'));
    const readOptional = (alias: string) => {
      const value = toNumber(field(row, alias));
      return Number.isFinite(value) && value >= 0 ? value : undefined;
    };
    const read = (alias: string) => readOptional(alias) ?? 0;
    // A source that keeps the outcomes gives all five; one that does not gives none, and then every operation counts.
    const counts = [readOptional('success'), readOptional('failed'), readOptional('cancelled'), readOptional('rejected'), readOptional('invalid')];
    const users = readOptional('users');
    result.push({
      itemId,
      ...(itemName ? { itemName } : {}),
      operation,
      hourStartUtc: iso(hour),
      cuSeconds: cu,
      operations: read('operations'),
      durationSeconds: read('durationSeconds'),
      p50DurationMs: read('p50DurationMs'),
      p90DurationMs: read('p90DurationMs'),
      avgDurationMs: read('avgDurationMs'),
      ...(counts.some((count) => count !== undefined)
        ? { outcomes: { success: counts[0] ?? 0, failed: counts[1] ?? 0, cancelled: counts[2] ?? 0, rejected: counts[3] ?? 0, invalid: counts[4] ?? 0 } }
        : {}),
      ...(users !== undefined ? { users } : {}),
    });
  }
  return result;
}

/** Rows of `buildOperationsQuery`. Rows that cannot be read are left out. Times come back in UTC, like those of `parseHourRows`. */
export function parseOperationRows(rows: Record<string, unknown>[], modelOffsetHours = 0): OperationRow[] {
  const shift = offsetMs(modelOffsetHours);
  const result: OperationRow[] = [];
  for (const row of rows) {
    const start = utcMs(field(row, 'start')) - shift;
    const end = utcMs(field(row, 'end')) - shift;
    const cu = toNumber(field(row, 'cuSeconds'));
    const itemName = text(field(row, 'itemName'));
    const operation = text(field(row, 'operation'));
    if (!itemName || !operation || !Number.isFinite(start) || !Number.isFinite(cu) || cu < 0) continue;
    result.push({
      itemName,
      operation,
      start: iso(start),
      end: iso(Number.isFinite(end) ? end : start),
      cuSeconds: cu,
      status: text(field(row, 'status')),
    });
  }
  return result;
}

const GUID_36 = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Capacity, workspace and item ids, the item kind, then the operation, the user and the utilization type. */
const HEAVY_KEY = new RegExp(`^${GUID_36}${GUID_36}(${GUID_36})Dataset(.*?)(Interactive|Background)$`, 'i');

/**
 * Rows of `buildHeavyQuery`: only the DAX queries (`Query`, interactive) of semantic models are kept, with the
 * item they ran on read from the key. Rows whose key does not read that way, or that cannot be read, are left out.
 */
export function parseHeavyRows(rows: Record<string, unknown>[], modelOffsetHours = 0): HeavyRow[] {
  const shift = offsetMs(modelOffsetHours);
  const result: HeavyRow[] = [];
  for (const row of rows) {
    const match = HEAVY_KEY.exec(text(field(row, 'key')));
    const start = utcMs(field(row, 'startUtc')) - shift;
    const cu = toNumber(field(row, 'cuSeconds'));
    if (!match || match[3].toLowerCase() !== 'interactive' || !match[2].startsWith('Query')) continue;
    if (!Number.isFinite(start) || !Number.isFinite(cu) || cu < 0) continue;
    const duration = toNumber(field(row, 'durationSeconds'));
    result.push({
      itemId: match[1].toLowerCase(),
      startUtc: iso(start),
      cuSeconds: cu,
      durationSeconds: Number.isFinite(duration) && duration >= 0 ? duration : 0,
      status: text(field(row, 'status')),
      user: match[2].slice('Query'.length),
    });
  }
  return result;
}

/**
 * Rows of `buildNoUserQuery`: only the DAX queries (`Query`) with no user, of any utilization type, with the item
 * they ran on read from the key. A key with a user, another operation or no item reading is left out, and so is a
 * row that cannot be read.
 */
export function parseNoUserRows(rows: Record<string, unknown>[]): NoUserRow[] {
  const result: NoUserRow[] = [];
  for (const row of rows) {
    const match = HEAVY_KEY.exec(text(field(row, 'key')));
    const dayMs = utcMs(field(row, 'day'));
    const operations = toNumber(field(row, 'operations'));
    const cu = toNumber(field(row, 'cuSeconds'));
    if (!match || match[2] !== 'Query') continue;
    if (!Number.isFinite(dayMs) || !Number.isFinite(operations) || operations <= 0 || !Number.isFinite(cu) || cu < 0) continue;
    result.push({ itemId: match[1].toLowerCase(), day: iso(dayMs).slice(0, 10), operations, cuSeconds: cu });
  }
  return result;
}

/* ----------------------------------------------------------------------------------------- *
 * Method
 * ----------------------------------------------------------------------------------------- */

export const MIN_VISIBLE_SHARE = 0.6;
export const MATCH_TOLERANCE_MS = 5_000;
export const OPEN_EXECUTION_MS = 120_000;
const HOUR_MS = 3_600_000;
/** Data this old has arrived: the Capacity Metrics app lags 15 to 60 minutes, so what is missing after an hour was never recorded. */
const SETTLED_AFTER_MS = HOUR_MS;
/** Assumption: the slowest tenth of queries costs this much more than their duration suggests. */
const TAIL_FACTOR = 1.25;

const PENDING_REMEDY =
  'Wait 15 to 60 minutes and ask again. If it stays empty, the Capacity Metrics model may not be readable (an expired data-source credential is a common cause) and its owner has to fix that.';

/** What holds however the cost is read back: who ran the probes, the cache, what is counted. */
export const COMMON_CAVEATS = [
  'The probes ran as one user (the app owner): cache sharing, row-level security and many users at once are not represented.',
  'Cold and warm cache effects are not separated. A repeated query was about as costly as the first run in tests (a very large Direct Lake model was cheaper once loaded), so the difference is usually small.',
  "The figures cover the DAX queries only, not the data agent's own token cost.",
  'The cost of a DirectQuery data source is not included, only the time the capacity spent on the query.',
];

const STANDARD_CAVEATS = [
  'The Capacity Metrics app lags, so data for the last hour can be incomplete and a low figure can rise when read again later.',
  ...COMMON_CAVEATS,
];

const looksLikeQuery = (operation: string) => /query/i.test(operation) && !/refresh/i.test(operation);
const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const normalizeId = (id: string) => id.replace(/[{}\s]/g, '').toLowerCase();
const hourOf = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
const sum = (values: number[]) => values.reduce((total, v) => total + v, 0);
const names = (ids: string[]) => ids.map((id) => `"${id}"`).join(', ');

export interface Run {
  pattern: ProbePlan['patterns'][number];
  startMs: number;
  /** Null while the execution has no end time. */
  endMs: number | null;
}

/** Executions that can have cost something: of this plan, started, and not failed. */
export function usableRuns(plan: ProbePlan, executions: ProbeExecution[]): Run[] {
  const patterns = new Map(plan.patterns.map((p) => [p.id, p]));
  const runs: Run[] = [];
  for (const e of executions) {
    const pattern = patterns.get(e.patternId);
    const startMs = utcMs(e.startedAt);
    if (!pattern || e.ok === false || !Number.isFinite(startMs)) continue;
    const endMs = e.endedAt === null ? Number.NaN : utcMs(e.endedAt);
    runs.push({ pattern, startMs, endMs: Number.isFinite(endMs) ? Math.max(endMs, startMs) : null });
  }
  return runs;
}

/**
 * Weighted quantile with midpoint positions: sorted samples sit at (cumulative weight minus half
 * their own weight) / total weight, and the quantile is interpolated linearly between neighbours and
 * held at the smallest and largest sample beyond them. With equal weights this is the usual
 * plotting-position quantile, and a P95 of fewer than 20 samples is the largest sample.
 */
export function weightedQuantile(samples: readonly { value: number; weight: number }[], q: number): number {
  const valid = samples.filter((s) => Number.isFinite(s.value));
  if (valid.length === 0) return 0;
  const hasWeight = valid.some((s) => s.weight > 0);
  const sorted = valid.map((s) => ({ value: s.value, weight: hasWeight ? Math.max(0, s.weight) : 1 })).sort((a, b) => a.value - b.value);
  const total = sum(sorted.map((s) => s.weight));

  let before = 0;
  const positions = sorted.map((s) => {
    const position = (before + s.weight / 2) / total;
    before += s.weight;
    return position;
  });
  const p = Math.min(1, Math.max(0, q));
  if (p <= positions[0]) return sorted[0].value;
  for (let i = 1; i < sorted.length; i++) {
    if (p <= positions[i]) {
      const span = positions[i] - positions[i - 1];
      const t = span > 0 ? (p - positions[i - 1]) / span : 1;
      return sorted[i - 1].value + t * (sorted[i].value - sorted[i - 1].value);
    }
  }
  return sorted[sorted.length - 1].value;
}

/** Weighted average; with no weights at all, the plain average. */
export function weightedMean(samples: readonly { value: number; weight: number }[]): number {
  const valid = samples.filter((s) => Number.isFinite(s.value));
  if (valid.length === 0) return 0;
  const weight = sum(valid.map((s) => Math.max(0, s.weight)));
  if (!(weight > 0)) return sum(valid.map((s) => s.value)) / valid.length;
  return sum(valid.map((s) => s.value * Math.max(0, s.weight))) / weight;
}

/**
 * The least spread the cost of a model's queries is taken to have, as a coefficient of variation (spread over average).
 * A handful of queries that all cost the same (most of a model's queries sit on the capacity's recording floor) do not
 * show how far the rest can be, and a precision of nothing would claim they do. Measured on 604 queries the capacity
 * recorded on 7 models, the cost within one model's complexity class has a median coefficient of variation of 0.49, and
 * with this floor the true average of a run of test queries lay within twice the stated standard error in 90% of 33,600
 * simulated runs, against 78% without it.
 */
export const MIN_SPREAD_CV = 0.5;

/**
 * How far the weighted average can be from what these queries cost on any other run: the standard error of the mean
 * as a percent of the mean, from the spread of the measured queries (weights of reliability, so equal weights give the
 * usual s / sqrt(n)), the spread never taken below `MIN_SPREAD_CV` of the average. Null when fewer than three queries
 * were measured, or the average is nothing.
 */
export function relativeStandardError(samples: readonly { value: number; weight: number }[]): number | null {
  const valid = samples.filter((s) => Number.isFinite(s.value) && s.weight > 0);
  if (valid.length < 3) return null;
  const total = sum(valid.map((s) => s.weight));
  const squares = sum(valid.map((s) => s.weight * s.weight));
  const mean = sum(valid.map((s) => s.value * s.weight)) / total;
  if (!(mean > 0)) return null;
  const denominator = total - squares / total;
  if (!(denominator > 0)) return null;
  const variance = Math.max(sum(valid.map((s) => s.weight * (s.value - mean) ** 2)) / denominator, (MIN_SPREAD_CV * mean) ** 2);
  const effective = (total * total) / squares;
  return (Math.sqrt(variance / effective) / mean) * 100;
}

const pendingRefresh = (message: string): ProbeCostResult => ({ ok: false, code: 'pending-refresh', message, remedy: PENDING_REMEDY });

/* ----------------------------------------------------------------------------------------- *
 * Operation rows
 * ----------------------------------------------------------------------------------------- */

/**
 * Matches each run to at most one operation and each operation to at most one run, runs in time
 * order, taking the operation whose start is closest to the run's start within the run's span
 * plus 5 seconds either side. Returns the CU of the matched operation per run, null when none.
 */
function matchOperations(runs: Run[], operations: OperationRow[], modelName: string): (number | null)[] {
  const candidates = operations
    .filter((o) => sameText(o.itemName, modelName) && looksLikeQuery(o.operation) && Number.isFinite(o.cuSeconds) && o.cuSeconds >= 0)
    .map((o) => ({ startMs: utcMs(o.start), cu: o.cuSeconds, used: false }))
    .filter((o) => Number.isFinite(o.startMs))
    .sort((a, b) => a.startMs - b.startMs);

  const result: (number | null)[] = runs.map(() => null);
  const order = runs.map((_, i) => i).sort((a, b) => runs[a].startMs - runs[b].startMs || a - b);
  for (const i of order) {
    const run = runs[i];
    const from = run.startMs - MATCH_TOLERANCE_MS;
    const to = (run.endMs ?? run.startMs + OPEN_EXECUTION_MS) + MATCH_TOLERANCE_MS;
    let best: (typeof candidates)[number] | null = null;
    for (const c of candidates) {
      if (c.used || c.startMs < from || c.startMs > to) continue;
      if (best === null || Math.abs(c.startMs - run.startMs) < Math.abs(best.startMs - run.startMs)) best = c;
    }
    if (best) {
      best.used = true;
      result[i] = best.cu;
    }
  }
  return result;
}

/** Queries sent in one call start together, so which operation belongs to which query is a guess. */
function mixesTiersInOneCall(runs: Run[]): boolean {
  const tiers = new Map<number, Set<QueryTier>>();
  for (const run of runs) tiers.set(run.startMs, (tiers.get(run.startMs) ?? new Set()).add(run.pattern.tier));
  return [...tiers.values()].some((set) => set.size > 1);
}

/**
 * The cost of the executions from what each one cost: the CU of the operation matched to it, null when none was.
 * `standard` closes the caveats: what holds however the operations were read.
 */
export function fromOperations(plan: ProbePlan, runs: Run[], cus: (number | null)[], standard: readonly string[] = STANDARD_CAVEATS): ProbeCostResult {
  const byTier = new Map<QueryTier, number[]>();
  const byPattern = new Map<string, number[]>();
  runs.forEach((run, i) => {
    const cu = cus[i];
    if (cu === null) return;
    byTier.set(run.pattern.tier, [...(byTier.get(run.pattern.tier) ?? []), cu]);
    byPattern.set(run.pattern.id, [...(byPattern.get(run.pattern.id) ?? []), cu]);
  });

  const tiers: TierCost[] = QueryTierSchema.options
    .filter((tier) => byTier.has(tier))
    .map((tier) => {
      const values = byTier.get(tier) ?? [];
      return {
        tier,
        executions: values.length,
        meanCuSeconds: sum(values) / values.length,
        lowCuSeconds: Math.min(...values),
        highCuSeconds: Math.max(...values),
        basis: 'item-operation' as const,
      };
    });

  // The same queries by the complexity the app read from their DAX: only when the plan carries it.
  const byClass = new Map<string, number[]>();
  runs.forEach((run, i) => {
    const cu = cus[i];
    if (cu === null || run.pattern.complexity === undefined) return;
    byClass.set(run.pattern.complexity, [...(byClass.get(run.pattern.complexity) ?? []), cu]);
  });
  const classes: ClassCost[] = COMPLEXITIES.filter((complexity) => byClass.has(complexity)).map((complexity) => {
    const values = byClass.get(complexity) ?? [];
    return { complexity, executions: values.length, meanCuSeconds: sum(values) / values.length, lowCuSeconds: Math.min(...values), highCuSeconds: Math.max(...values) };
  });

  // What each query of the plan cost, so the admin who gave their own questions sees which one weighs.
  const patterns: PatternCost[] = plan.patterns
    .filter((p) => byPattern.has(p.id))
    .map((p) => {
      const values = byPattern.get(p.id) ?? [];
      return { id: p.id, executions: values.length, meanCuSeconds: sum(values) / values.length, lowCuSeconds: Math.min(...values), highCuSeconds: Math.max(...values) };
    });

  // Each pattern carries its plan weight, split over its measured executions.
  const samples = plan.patterns.flatMap((p) => {
    const values = byPattern.get(p.id) ?? [];
    return values.map((value) => ({ value, weight: p.weight / values.length }));
  });

  const matched = cus.filter((c) => c !== null).length;
  const caveats: string[] = [];
  if (matched < runs.length) {
    caveats.push(`${runs.length - matched} of ${runs.length} executions could not be matched to an operation and are left out.`);
  }
  const unmeasured = plan.patterns.filter((p) => !byPattern.has(p.id)).map((p) => p.id);
  if (unmeasured.length > 0) {
    caveats.push(`No measured query for pattern${unmeasured.length === 1 ? '' : 's'} ${names(unmeasured)}, so the mixture only covers the others.`);
  }
  if (mixesTiersInOneCall(runs)) {
    caveats.push('Queries sent in one call start together, so their operations cannot be told apart: tier figures of such calls can be swapped, the mixture is not affected.');
  }

  return {
    ok: true,
    planId: plan.id,
    tiers,
    ...(classes.length > 0 ? { classes } : {}),
    ...(patterns.length > 0 ? { patterns } : {}),
    mixtureMeanCuSeconds: weightedMean(samples),
    mixtureMedianCuSeconds: weightedQuantile(samples, 0.5),
    mixtureP95CuSeconds: weightedQuantile(samples, 0.95),
    precisionPct: relativeStandardError(samples),
    queries: matched,
    caveats: [...caveats, ...standard],
  };
}

/* ----------------------------------------------------------------------------------------- *
 * Hour rows
 * ----------------------------------------------------------------------------------------- */

/** A query row of the item, with the hour it belongs to. */
interface Hour {
  bucket: number;
  row: HourRow;
}

/**
 * The window to read hour rows for: every hour the probes ran in, and `beforeHours` hours before
 * them for the usual cost of the model's other queries. Pass the rows read for it as both `hours`
 * and `controlHours`. Null when no execution has a usable time.
 */
export function probeWindow(executions: ProbeExecution[], beforeHours = 6): { fromUtc: Date; toUtc: Date } | null {
  const times = executions
    .flatMap((e) => [utcMs(e.startedAt), e.endedAt === null ? Number.NaN : utcMs(e.endedAt)])
    .filter((ms) => Number.isFinite(ms));
  if (times.length === 0) return null;
  const before = Math.min(72, Math.max(0, Math.round(beforeHours)));
  return {
    fromUtc: new Date(hourOf(Math.min(...times)) - before * HOUR_MS),
    toUtc: new Date(hourOf(Math.max(...times)) + HOUR_MS),
  };
}

/** Query rows of the model's item, one per item, operation and hour. */
function queryHours(rows: HourRow[] | undefined, plan: ProbePlan): Hour[] {
  const byKey = new Map<string, Hour>();
  for (const row of rows ?? []) {
    const ms = utcMs(row.hourStartUtc);
    const isItem = row.itemId ? normalizeId(row.itemId) === normalizeId(plan.modelArtifactId) : sameText(row.itemName ?? '', plan.modelName);
    if (!isItem || !looksLikeQuery(row.operation) || !Number.isFinite(ms) || !Number.isFinite(row.cuSeconds) || row.cuSeconds < 0) continue;
    const bucket = hourOf(ms);
    // The same hour fetched twice must not count twice: keep the fuller row.
    const key = `${row.operation.toLowerCase()}|${bucket}`;
    const known = byKey.get(key);
    if (!known || row.operations > known.row.operations || (row.operations === known.row.operations && row.cuSeconds > known.row.cuSeconds)) {
      byKey.set(key, { bucket, row });
    }
  }
  return [...byKey.values()];
}

/** Median and P95 as multiples of the mean, from the duration percentiles of the hours (weighted by operations). */
function spread(hours: Hour[]): { medianRatio: number; p95Ratio: number; known: boolean } {
  const weights = hours.map((h) => h.row.operations);
  const total = sum(weights);
  const mean = (pick: (r: HourRow) => number) =>
    total > 0 ? sum(hours.map((h, i) => pick(h.row) * weights[i])) / total : sum(hours.map((h) => pick(h.row))) / Math.max(1, hours.length);
  const avg = mean((r) => r.avgDurationMs);
  const p50 = mean((r) => r.p50DurationMs);
  const p90 = mean((r) => r.p90DurationMs);
  const known = avg > 0 && p50 > 0 && p90 > 0;
  return { medianRatio: known ? p50 / avg : 1, p95Ratio: (known ? p90 / avg : 1) * TAIL_FACTOR, known };
}

function fromHours(plan: ProbePlan, runs: Run[], data: ProbeCostData, now: number): ProbeCostResult {
  const hours = queryHours(data.hours, plan);

  const bucketsOf = (run: Run) => {
    const buckets = new Set([hourOf(run.startMs)]);
    if (run.endMs !== null) buckets.add(hourOf(run.endMs));
    return buckets;
  };
  const probeBuckets = new Set(runs.flatMap((r) => [...bucketsOf(r)]));
  const probeHours = hours.filter((h) => probeBuckets.has(h.bucket));
  const present = new Set(probeHours.map((h) => h.bucket));
  if (present.size === 0) return pendingRefresh('The Capacity Metrics model has no query data for the hour the probes ran in yet.');

  const covered = runs.filter((r) => [...bucketsOf(r)].some((b) => present.has(b)));

  // The service loads an idle model before it answers the first probe. That one-off is in the hour's total and is
  // one of its operations, but it is not what a query costs: it is taken out of both.
  const loads = (data.heavy ?? [])
    .filter((row) => SERVICE_USER.test(row.user ?? '') && Number.isFinite(row.cuSeconds) && row.cuSeconds >= 0)
    .map((row) => ({ bucket: hourOf(utcMs(row.startUtc)), cuSeconds: row.cuSeconds }))
    .filter((row) => present.has(row.bucket));
  const loadsIn = (buckets: Set<number>) => loads.filter((row) => buckets.has(row.bucket));
  const loadCu = sum(loads.map((row) => row.cuSeconds));

  const operations = Math.max(0, sum(probeHours.map((h) => h.row.operations)) - loads.length);
  // Fabric records only queries that last about one 16 ms step, so a plan of very light queries can stay below this
  // share for good. Data that has had an hour to arrive is taken as it is; before that, a low share means lag.
  const lastMs = Math.max(...runs.map((r) => r.endMs ?? r.startMs));
  const settled = Number.isFinite(lastMs) && now - lastMs >= SETTLED_AFTER_MS;
  const fewVisible = operations < MIN_VISIBLE_SHARE * covered.length;
  if (fewVisible && !(settled && operations > 0)) {
    return pendingRefresh(
      `Only ${operations} of ${covered.length} probe queries show in the Capacity Metrics data for the probe hour so far. Fabric records only queries that last about 16 ms or more, so very light probes can stay below this share; an hour after the last probe the app reads what is there.`
    );
  }

  // The other queries of the probe hour cost what the model's queries usually cost per operation. The hours
  // without probes tell that: per operation, not per hour, because the traffic of a model changes a lot between hours.
  const controlRows = queryHours(data.controlHours, plan).filter((h) => !probeBuckets.has(h.bucket));
  const controlOperations = sum(controlRows.map((h) => h.row.operations));
  const controlCount = new Set(controlRows.filter((h) => h.row.operations > 0).map((h) => h.bucket)).size;
  const usualCuPerOperation = controlOperations > 0 ? sum(controlRows.map((h) => h.row.cuSeconds)) / controlOperations : 0;

  const cuIn = (buckets: Set<number>) =>
    sum(probeHours.filter((h) => buckets.has(h.bucket)).map((h) => h.row.cuSeconds)) - sum(loadsIn(buckets).map((row) => row.cuSeconds));
  const operationsIn = (buckets: Set<number>) =>
    Math.max(0, sum(probeHours.filter((h) => buckets.has(h.bucket)).map((h) => h.row.operations)) - loadsIn(buckets).length);
  const usualOf = (buckets: Set<number>, probes: number) => usualCuPerOperation * Math.max(0, operationsIn(buckets) - probes);
  const net = (buckets: Set<number>, probes: number) => cuIn(buckets) - usualOf(buckets, probes);

  const total = net(present, covered.length);
  if (!(total > 0)) {
    return {
      ok: false,
      code: 'inconclusive',
      message: `The probe hour used no more CU (${cuIn(present).toFixed(1)} CU seconds for ${operations} queries) than the other queries of the model usually use (${usualOf(present, covered.length).toFixed(1)} CU seconds), so what the probes cost cannot be told apart.`,
      remedy:
        'Run the probes again when few other people use the model, or keep the DAX cost read from the model’s own history. This is not a problem with the Capacity Metrics data.',
    };
  }
  const mean = total / covered.length;

  const wide = spread(probeHours);
  const median = Math.min(mean, mean * wide.medianRatio);
  const p95 = Math.max(mean, mean * wide.p95Ratio);

  // Tiers can only be told apart when no hour holds the executions of two tiers.
  const bucketsByTier = new Map<QueryTier, Set<number>>();
  for (const run of covered) {
    const set = bucketsByTier.get(run.pattern.tier) ?? new Set<number>();
    for (const b of bucketsOf(run)) if (present.has(b)) set.add(b);
    bucketsByTier.set(run.pattern.tier, set);
  }
  const claimed = [...bucketsByTier.values()].flatMap((set) => [...set]);
  const separable = claimed.length === new Set(claimed).size;

  const tierCosts: TierCost[] = separable
    ? QueryTierSchema.options
        .filter((tier) => bucketsByTier.has(tier))
        .map((tier) => {
          const buckets = bucketsByTier.get(tier) ?? new Set<number>();
          const executions = covered.filter((r) => r.pattern.tier === tier).length;
          const tierMean = net(buckets, executions) / executions;
          const tierSpread = spread(probeHours.filter((h) => buckets.has(h.bucket)));
          return {
            tier,
            executions,
            meanCuSeconds: tierMean,
            lowCuSeconds: Math.min(tierMean, tierMean * tierSpread.medianRatio),
            highCuSeconds: Math.max(tierMean, tierMean * tierSpread.p95Ratio),
            basis: 'item-hour' as const,
          };
        })
    : [];
  // A tier whose hour was no busier than the usual traffic cannot be read: no tiers rather than a zero.
  const tiersReadable = tierCosts.every((t) => t.meanCuSeconds > 0);
  const tiers = tiersReadable ? tierCosts : [];

  const caveats: string[] = [
    'Cost comes from the hourly totals of the model, not from single queries: it is (CU of the probe hour minus what its other queries usually cost) divided by the number of probe queries.',
  ];
  if (!separable) caveats.push('Tiers ran in the same hour, only the mixture is measured.');
  if (loads.length > 0) {
    caveats.push(
      `The service loaded the model in the probe hour (${loads.length === 1 ? 'one operation' : `${loads.length} operations`}, ${loadCu.toFixed(1)} CU seconds). That is a one-off after an idle spell, not a cost per query, so it was taken out.`
    );
  }
  if (fewVisible) {
    caveats.push(
      `Only ${operations} of ${covered.length} probe queries are recorded as operations: Fabric records only queries that last about 16 ms or more. The lighter ones are in the hour’s CU total, which is divided by all ${covered.length} probes.`
    );
  }
  if (separable && !tiersReadable) caveats.push('The hour of at least one tier was no busier than the usual traffic of the model, so only the mixture is measured.');
  if (controlOperations > 0) {
    const others = Math.max(0, Math.round(operations - covered.length));
    caveats.push(
      `The other queries of the probe hour (${others}) were counted at the usual ${usualCuPerOperation.toFixed(2)} CU seconds per query of ${controlCount} control hour${controlCount === 1 ? '' : 's'} without probes, and subtracted.`
    );
  } else {
    caveats.push('No control hours were available, so other queries on the model in the probe hour are counted as probe cost.');
  }
  caveats.push(
    wide.known
      ? `Median and P95 are estimated from the duration percentiles of the probe hour (CU assumed proportional to duration, P95 with a ${TAIL_FACTOR} tail factor), not measured per query.`
      : `The duration percentiles were missing, so median and P95 only rest on the ${TAIL_FACTOR} tail factor.`
  );
  const other = Math.round(operations - covered.length);
  if (other > 0 && controlOperations === 0) {
    caveats.push(`The probe hour also holds about ${other} other quer${other === 1 ? 'y' : 'ies'} on the model, which can inflate the result.`);
  }
  if (covered.length < runs.length) {
    caveats.push(`${runs.length - covered.length} of ${runs.length} executions ran in an hour with no data yet and are left out.`);
  }
  const weights = plan.patterns.map((p) => p.weight);
  if (Math.max(...weights) - Math.min(...weights) > 1e-9) {
    caveats.push('Hour data cannot separate the patterns, so every execution counts equally instead of by its weight.');
  }
  if (separable && tiers.length > 0) {
    caveats.push('Low and high of a tier are estimated from the duration percentiles of its hour, not measured per query.');
  }

  return {
    ok: true,
    planId: plan.id,
    tiers,
    mixtureMeanCuSeconds: mean,
    mixtureMedianCuSeconds: median,
    mixtureP95CuSeconds: p95,
    queries: covered.length,
    caveats: [...caveats, ...STANDARD_CAVEATS],
  };
}

/* ----------------------------------------------------------------------------------------- *
 * Public
 * ----------------------------------------------------------------------------------------- */

/**
 * The cost of the executed probes. Operation rows are used when they match at least 60% of the
 * executions (basis `item-operation`); otherwise the hour rows (basis `item-hour`). Without enough
 * data of either kind the result is `pending-refresh`: the Capacity Metrics model lags. When the
 * probe hour used no more than the model's other queries usually use, it is `inconclusive`, never a zero.
 *
 * The array form of the third argument is the older shape: operation rows only.
 */
export function computeProbeCosts(
  plan: ProbePlan,
  executions: ProbeExecution[],
  data: ProbeCostData | OperationRow[] = {},
  options: { now?: number } = {}
): ProbeCostResult {
  const input: ProbeCostData = Array.isArray(data) ? { operations: data } : data;

  if (executions.length === 0) {
    return {
      ok: false,
      code: 'no-plan',
      message: 'No probe query has run for this plan, so there is nothing to measure.',
      remedy: 'Ask the admin to approve a probe plan and let the advisor run it, then read the costs again.',
    };
  }
  const runs = usableRuns(plan, executions);
  if (runs.length === 0) {
    return {
      ok: false,
      code: 'error',
      message: 'Every probe execution failed or does not belong to this plan, so there is nothing to measure.',
      remedy: 'Check the queries of the plan against the model and run the probes again.',
    };
  }

  const cus = matchOperations(runs, input.operations ?? [], plan.modelName);
  const matched = cus.filter((c) => c !== null).length;
  if (matched >= MIN_VISIBLE_SHARE * runs.length) return fromOperations(plan, runs, cus);

  if ((input.hours ?? []).length > 0) return fromHours(plan, runs, input, options.now ?? Date.now());

  return pendingRefresh(
    matched > 0
      ? `Only ${matched} of ${runs.length} probe executions show as operations in the Capacity Metrics model so far.`
      : 'The Capacity Metrics model has no data for the probe queries yet.'
  );
}
