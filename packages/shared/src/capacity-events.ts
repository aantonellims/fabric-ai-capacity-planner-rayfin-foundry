/**
 * The query that reads what a semantic model's test queries cost from the capacity operation events that the Fabric
 * Platform Monitoring accelerator keeps (its `CapacityOperation` table): one row per operation, with the operation's
 * own CU cost. The app's function runs it itself, so what is validated here is what reaches the database: a model id
 * that is a GUID and moments that are real and close together.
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

/**
 * The query that lists what each query of a semantic model cost between two moments: one row for each operation that
 * ran, oldest first. The test queries of the planner use it, to match each of their runs to its operation. Null when
 * the model's id is not a GUID, a moment is not a moment, or the window is empty or longer than {@link MAX_OPERATIONS_SPAN_MS}.
 */
export function operationsQuery(model: string, window: OperationsWindow): string | null {
  if (!isModelGuid(model)) return null;
  const { fromUtc, toUtc } = window ?? ({} as OperationsWindow);
  if (!isUtcInstant(fromUtc) || !isUtcInstant(toUtc)) return null;
  const span = Date.parse(toUtc) - Date.parse(fromUtc);
  if (!(span > 0) || span > MAX_OPERATIONS_SPAN_MS) return null;
  return [
    `// The queries of this semantic model that ran between two moments (UTC), one row each, in CU-s.`,
    `let model = guid(${model.toLowerCase()});`,
    EVENTS_TABLE,
    `| where itemId == model and itemKind == "Dataset" and operationName == "Query"`,
    `| where operationStartTime >= datetime(${fromUtc}) and operationStartTime < datetime(${toUtc})`,
    `| where ${RAN}`,
    `| project startUtc = operationStartTime, durationMs, cuSeconds = round(todouble(capacityUnitMs) / 1000.0, 4), delayMs = throttlingDelayMs`,
    `| order by startUtc asc`,
    `| take ${MAX_OPERATIONS_ROWS}`,
  ].join('\n');
}
