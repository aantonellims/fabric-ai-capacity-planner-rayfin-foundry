/**
 * The query that reads what a semantic model's test queries cost from the capacity operation events that the Fabric
 * Platform Monitoring accelerator keeps (its `CapacityOperation` table): one row per operation, with the operation's
 * own CU cost. The app's function runs it itself, so what is validated here is what reaches the database: a model id
 * that is a GUID and moments that are real, close together and recent (the cost of the test queries that just ran, not
 * the history of the model).
 *
 * Browser-safe: no Node.js imports.
 */

/** The table of the accelerator's Capacity Utilization KQL database that the query reads. */
export const EVENTS_TABLE = 'CapacityOperation';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids are written into a query, so only a GUID is: anything else would be text in the query. */
export const isModelGuid = (id: string): boolean => GUID.test(id);

/** The rule “ran”: the capacity did not reject the operation and it was not invalid, as FUAM counts the operations that ran. */
const RAN = 'status !in ("Rejected", "Invalid")';

/** The moments, in UTC, between which the operations of a model are read: the minutes the test queries ran in. */
export interface OperationsWindow {
  fromUtc: string;
  toUtc: string;
}

/** The longest window of operations one read covers: the test queries of one run take minutes, not hours. */
export const MAX_OPERATIONS_SPAN_MS = 6 * 3_600_000;

/**
 * How far back a window may start. The planner reads the cost of its test queries within minutes of running them and
 * the accelerator delivers its events in about an hour at the most; a longer look back would be a way to read the
 * operations of any model for any past day.
 */
export const MAX_OPERATIONS_LOOKBACK_MS = 24 * 3_600_000;

/** How far past the clock of the reader a window may end: the clock of the browser and the clock of the function are never the same, and no window is in the future. */
export const MAX_OPERATIONS_LEAD_MS = 5 * 60_000;

/** The most operations one read returns: a plan of test queries runs at most 60 queries. */
export const MAX_OPERATIONS_ROWS = 500;

/** The columns of the rows {@link operationsQuery} returns: when an operation started (UTC), how long it lasted, what it cost, and how long throttling delayed it. */
export const OPERATIONS_COLUMNS = ['startUtc', 'durationMs', 'cuSeconds', 'delayMs'] as const;

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** A moment written `2026-11-18T13:21:07Z` (milliseconds allowed) that exists: the format alone would let a 30th of February through. */
export function isUtcInstant(value: string): boolean {
  if (typeof value !== 'string' || !INSTANT.test(value)) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

/** Why a window cannot be read: see {@link operationsWindowProblem}. */
export type OperationsWindowProblem = 'invalid' | 'too-old' | 'too-late';

/**
 * Why a window cannot be read at `nowMs` (milliseconds since 1970, UTC), or null when it can: `invalid` when a moment is
 * not a moment or the window is empty or longer than {@link MAX_OPERATIONS_SPAN_MS}, `too-old` when it starts more than
 * {@link MAX_OPERATIONS_LOOKBACK_MS} before `nowMs`, `too-late` when it ends more than {@link MAX_OPERATIONS_LEAD_MS}
 * after it. The limits themselves are allowed, and a `nowMs` that is not a number refuses every window.
 */
export function operationsWindowProblem(window: OperationsWindow, nowMs: number): OperationsWindowProblem | null {
  const { fromUtc, toUtc } = window ?? ({} as OperationsWindow);
  if (!isUtcInstant(fromUtc) || !isUtcInstant(toUtc)) return 'invalid';
  const from = Date.parse(fromUtc);
  const to = Date.parse(toUtc);
  if (!(to - from > 0) || to - from > MAX_OPERATIONS_SPAN_MS) return 'invalid';
  if (!(from >= nowMs - MAX_OPERATIONS_LOOKBACK_MS)) return 'too-old';
  if (!(to <= nowMs + MAX_OPERATIONS_LEAD_MS)) return 'too-late';
  return null;
}

/**
 * The query that lists what each query of a semantic model cost between two moments: one row for each operation that
 * ran, oldest first. The test queries of the planner use it, to match each of their runs to its operation. Null when
 * the model's id is not a GUID, or the window is not one that {@link operationsWindowProblem} lets through at `nowMs`.
 */
export function operationsQuery(model: string, window: OperationsWindow, nowMs: number): string | null {
  if (!isModelGuid(model) || operationsWindowProblem(window, nowMs) !== null) return null;
  const { fromUtc, toUtc } = window;
  return [
    `// The queries of this semantic model that ran between two moments (UTC), one row each, in CU-s.`,
    `let model = guid(${model.toLowerCase()});`,
    // An operation billed on demand draws no capacity unit from the capacity: the raw event says so (data schema 1.2, `billingMode`), the table of operations has no such column, and its id is the raw event's.
    // The raw side is read for the same window and one hour more (events arrive up to an hour after the operation), and nothing else.
    `let onDemand = CapacityEventsRaw`,
    `| where ['time'] >= datetime(${fromUtc}) and ['time'] < datetime(${toUtc}) + 1h`,
    `| where tostring(data.billingMode) == "OnDemand"`,
    `| project id;`,
    EVENTS_TABLE,
    `| where itemId == model and itemKind == "Dataset" and operationName == "Query"`,
    `| where operationStartTime >= datetime(${fromUtc}) and operationStartTime < datetime(${toUtc})`,
    `| where ${RAN}`,
    `| join kind=leftanti onDemand on id`,
    `| project startUtc = operationStartTime, durationMs, cuSeconds = round(todouble(capacityUnitMs) / 1000.0, 4), delayMs = throttlingDelayMs`,
    `| order by startUtc asc`,
    `| take ${MAX_OPERATIONS_ROWS}`,
  ].join('\n');
}
