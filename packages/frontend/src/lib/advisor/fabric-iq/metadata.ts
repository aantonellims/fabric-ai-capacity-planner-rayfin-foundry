/**
 * The metadata queries the app runs itself to profile a model, and the readers of their answers.
 *
 * The three counting queries are pure INFO.VIEW.* reads (no user table is touched), cheap, and sent in ONE
 * ExecuteQuery call, together with the measure logic query of logic.ts (the bridge takes up to four). The tool
 * answers one text part per query, each one JSON document:
 *   { "executionResult": { "tables": [{ "columns": [{ "name", "type" }], "rows": [[...]] }] }, "semanticModel": {...} }
 * and a query that fails is plain error text in its place, so the others still answer. Text the server adds after
 * the answers (static-analysis suggestions on the DAX) is not JSON and is skipped. Int64 values sometimes arrive as
 * numeric strings ("608"), and a COUNTROWS over no rows is blank (null): both are read as counts.
 * A model with more than one storage mode gets one more small INFO.VIEW.TABLES read, for the mode of each table.
 */
import { cleanName, cleanText, isRecord, pick, splitParts, toCount } from './json';

/** Verbatim from agent/scripts/capture-fixtures.mjs, which captured the fixtures these were checked against. */
export const METADATA_QUERIES: readonly string[] = [
  'EVALUATE ROW("tables", COUNTROWS(INFO.VIEW.TABLES()), "import", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Import")), 0), "directQuery", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "DirectQuery")), 0), "dual", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Dual")), 0), "directLake", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Direct Lake")), 0), "calcTables", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT ISBLANK([Expression]) && ISBLANK([CalculationGroupPrecedence]))), 0), "calcGroups", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT ISBLANK([CalculationGroupPrecedence]))), 0))',
  'EVALUATE ROW("relationships", COUNTROWS(INFO.VIEW.RELATIONSHIPS()), "manyToMany", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), [FromCardinality] = "Many" && [ToCardinality] = "Many")), 0), "bidirectional", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), [CrossFilteringBehavior] = "BothDirections")), 0), "inactive", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), NOT [IsActive])), 0))',
  'EVALUATE ROW("columns", COUNTROWS(INFO.VIEW.COLUMNS()), "calculatedColumns", COALESCE(COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [Type] = "Calculated")), 0), "measures", COUNTROWS(INFO.VIEW.MEASURES()), "measuresWithExpression", COALESCE(COUNTROWS(FILTER(INFO.VIEW.MEASURES(), NOT ISBLANK([Expression]))), 0))',
];

/** Rows to ask for per query: each query answers with one row. */
export const METADATA_MAX_ROWS = 20;

/**
 * Kept under the 2,000 characters the probe gate still reads as a metadata query, though the app sends this
 * one itself: the tables that do not fit are the lowest ranked ones.
 */
const MODES_QUERY_MAX_CHARS = 1_900;

/**
 * The storage mode of the given tables, one row each: [name, mode]. A model with more than one storage mode
 * (a composite model, for instance) does not say which table has which in the counts of the metadata queries.
 * The names go into DAX strings with their double quotes doubled, so a name cannot end the string.
 * Null when there is no name to ask for.
 */
export function storageModesQuery(tableNames: readonly string[]): string | null {
  const head = 'EVALUATE SELECTCOLUMNS(FILTER(INFO.VIEW.TABLES(), [Name] IN {';
  const tail = '}), "name", [Name], "mode", [StorageMode])';
  const literals: string[] = [];
  let length = head.length + tail.length;
  for (const name of tableNames) {
    const literal = `"${name.replace(/"/g, '""')}"`;
    if (length + literal.length + 2 > MODES_QUERY_MAX_CHARS) break;
    literals.push(literal);
    length += literal.length + 2;
  }
  return literals.length > 0 ? `${head}${literals.join(', ')}${tail}` : null;
}

/** The storage mode of each table the answer lists, by lower-cased table name. Empty when it lists none. */
export function parseStorageModes(text: string): Map<string, string> {
  const modes = new Map<string, string>();
  for (const part of splitParts(text)) {
    if (!('json' in part) || !isRecord(part.json)) continue;
    const execution = pick(part.json, 'executionResult');
    const tables = isRecord(execution) ? pick(execution, 'tables') : undefined;
    if (!Array.isArray(tables)) continue;
    for (const table of tables) {
      if (!isRecord(table)) continue;
      const columns = pick(table, 'columns');
      const rows = pick(table, 'rows');
      if (!Array.isArray(columns) || !Array.isArray(rows)) continue;
      const names = columns.map((column) => (isRecord(column) ? String(pick(column, 'name')).toLowerCase() : ''));
      const nameAt = names.indexOf('name');
      const modeAt = names.indexOf('mode');
      if (nameAt < 0 || modeAt < 0) continue;
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        const name = cleanName(row[nameAt]);
        const mode = cleanText(row[modeAt], 30);
        if (name !== '' && mode !== '') modes.set(name.toLowerCase(), mode);
      }
    }
  }
  return modes;
}

export interface StorageCounts {
  tables: number;
  import: number;
  directQuery: number;
  dual: number;
  directLake: number;
  /** Tables defined by a DAX expression, calculation groups excluded. */
  calculatedTables: number;
  calculationGroups: number;
}

export interface RelationshipCounts {
  total: number;
  manyToMany: number;
  bidirectional: number;
  inactive: number;
}

export interface ObjectCounts {
  columns: number;
  calculatedColumns: number;
  measures: number;
  /** Measures whose expression the caller can read. Often every measure (a model the caller owns) or none. */
  measuresWithExpression: number;
}

/** How many measures use each costly pattern, counted inside the model: the numbers only, never an expression. */
export interface LogicCounts {
  /** Measures whose expression the query could read: the counts below are over these. */
  readableMeasures: number;
  iteratorsOverLargeTables: number;
  distinctCounts: number;
  nestedCalculate: number;
  timeIntelligence: number;
  topNOrRank: number;
  dynamicSegmentation: number;
}

/** Each group is null when its query did not answer. */
export interface ModelMetadata {
  storage: StorageCounts | null;
  relationships: RelationshipCounts | null;
  objects: ObjectCounts | null;
  /** The measure logic query's counts (logic.ts). Null when it did not answer. */
  logic: LogicCounts | null;
  /** True when the answer holds row counts instead of rows: it came through a summary-only caller, so nothing can be read. */
  summaryOnly: boolean;
}

/** `{"rows": n, "columns": [...]}`: what a summary-only caller gets for each query. */
function isSummary(document: unknown): boolean {
  return (
    isRecord(document) &&
    pick(document, 'executionResult') === undefined &&
    typeof pick(document, 'rows') === 'number' &&
    Array.isArray(pick(document, 'columns'))
  );
}

/** Cells of every result table in a JSON document, by lower-cased column name. */
export function readCells(document: unknown, cells: Map<string, unknown>): void {
  if (!isRecord(document)) return;
  const execution = pick(document, 'executionResult');
  const tables = isRecord(execution) ? pick(execution, 'tables') : undefined;
  if (!Array.isArray(tables)) return;
  for (const table of tables) {
    if (!isRecord(table)) continue;
    const columns = pick(table, 'columns');
    const rows = pick(table, 'rows');
    if (!Array.isArray(columns) || !Array.isArray(rows) || !Array.isArray(rows[0])) continue;
    const row: unknown[] = rows[0];
    columns.forEach((column, index) => {
      const name = isRecord(column) ? pick(column, 'name') : undefined;
      if (typeof name === 'string') cells.set(name.toLowerCase(), row[index]);
    });
  }
}

function readGroup<K extends string>(cells: Map<string, unknown>, keys: readonly K[]): Record<K, number> | null {
  const group = {} as Record<K, number>;
  for (const key of keys) {
    const name = key.toLowerCase();
    if (!cells.has(name)) return null;
    const value = cells.get(name);
    // BLANK is how a count over no rows comes back.
    const count = value === null ? 0 : toCount(value);
    if (count === null) return null;
    group[key] = count;
  }
  return group;
}

export function parseMetadata(text: string): ModelMetadata {
  const cells = new Map<string, unknown>();
  let summaryOnly = false;
  for (const part of splitParts(text)) {
    if (!('json' in part)) continue;
    readCells(part.json, cells);
    if (isSummary(part.json)) summaryOnly = true;
  }

  const storage = readGroup(cells, ['tables', 'import', 'directQuery', 'dual', 'directLake', 'calcTables', 'calcGroups'] as const);
  const relationships = readGroup(cells, ['relationships', 'manyToMany', 'bidirectional', 'inactive'] as const);
  const objects = readGroup(cells, ['columns', 'calculatedColumns', 'measures', 'measuresWithExpression'] as const);
  const logic = readGroup(cells, [
    'readableMeasures',
    'iteratorsOverLargeTables',
    'distinctCounts',
    'nestedCalculate',
    'timeIntelligence',
    'topNOrRank',
    'dynamicSegmentation',
  ] as const);

  return {
    storage: storage && {
      tables: storage.tables,
      import: storage.import,
      directQuery: storage.directQuery,
      dual: storage.dual,
      directLake: storage.directLake,
      calculatedTables: storage.calcTables,
      calculationGroups: storage.calcGroups,
    },
    relationships: relationships && {
      total: relationships.relationships,
      manyToMany: relationships.manyToMany,
      bidirectional: relationships.bidirectional,
      inactive: relationships.inactive,
    },
    objects,
    logic,
    summaryOnly,
  };
}
