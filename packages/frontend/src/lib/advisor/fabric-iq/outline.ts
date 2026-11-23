/**
 * The outline of a model that the agent reads to write probe DAX: real table, column and measure names.
 *
 * The schema is large (the Capacity Metrics model: 77 tables, 736 columns, 271 measures, 64 relationships)
 * and the agent can take about 7 KB, so the outline is a ranked selection, not a copy:
 *  - tables: measure tables first (they hold the measures to call), then by how many relationships they take
 *    part in, so the hub dimensions and the main facts survive;
 *  - columns: join keys, other keys and dates lead, but never take more than half the slots, so names and
 *    categories (what a question filters and groups by) are still there, listed before the plain columns;
 *  - measures: from the tables with the most measures, in the order the model lists them;
 *  - relationships: those between the tables that are shown first.
 * Everything is ordered by rank and then by the schema's own order, so the same schema gives the same outline.
 */
import type { ModelOutline } from '../contracts';

import { isRowNumberColumn, type ParsedSchema, type SchemaColumn, type SchemaTable } from './schema';

export type TableKind = ModelOutline['tables'][number]['kind'];

export interface OutlineLimits {
  tables: number;
  columns: number;
  measures: number;
  relationships: number;
  /** Measure format strings are long and say little about how to query: dropped when space is short. */
  formats: boolean;
}

/** What ModelOutlineSchema allows at most. */
export const MAX_LIMITS: OutlineLimits = { tables: 30, columns: 14, measures: 60, relationships: 40, formats: true };

/** From everything the contract allows down to a few names, for when the result has to fit in a small budget. */
export const FIT_LEVELS: readonly OutlineLimits[] = [
  MAX_LIMITS,
  { ...MAX_LIMITS, formats: false },
  { tables: 30, columns: 12, measures: 50, relationships: 40, formats: false },
  { tables: 24, columns: 10, measures: 40, relationships: 30, formats: false },
  { tables: 20, columns: 8, measures: 32, relationships: 24, formats: false },
  { tables: 16, columns: 7, measures: 26, relationships: 20, formats: false },
  { tables: 14, columns: 6, measures: 22, relationships: 16, formats: false },
  { tables: 12, columns: 6, measures: 18, relationships: 14, formats: false },
  { tables: 10, columns: 5, measures: 15, relationships: 12, formats: false },
  { tables: 9, columns: 5, measures: 12, relationships: 10, formats: false },
  { tables: 8, columns: 4, measures: 10, relationships: 8, formats: false },
  { tables: 6, columns: 4, measures: 8, relationships: 6, formats: false },
  { tables: 5, columns: 3, measures: 6, relationships: 5, formats: false },
  { tables: 4, columns: 2, measures: 4, relationships: 4, formats: false },
  { tables: 3, columns: 0, measures: 3, relationships: 3, formats: false },
];

/** A fact table with at least this many columns counts as a large one. */
export const WIDE_FACT_COLUMNS = 8;

interface TableInfo {
  table: SchemaTable;
  /** Position in the schema: the tie-breaker that keeps the outline stable. */
  index: number;
  /** Without the hidden RowNumber column of every table. */
  columns: SchemaColumn[];
  joinColumns: Set<string>;
  /** Relationships in which this table is on the PK (one) side. */
  oneSide: number;
  /** Relationships in which this table is on the FK (many) side. */
  manySide: number;
  kind: TableKind;
}

/**
 * The many side of a relationship is a fact and the one side a dimension. A table that is both (a snowflake
 * dimension) is whatever it is more often: `Items` on the one side of 18 relationships and the many side of
 * one is a dimension. On a tie the many side wins, as the contract has it. The schema gives no cardinality, so
 * this is a guess from the PK and FK sides.
 */
function kindOf(info: Pick<TableInfo, 'oneSide' | 'manySide'>): TableKind {
  if (info.manySide >= 1 && info.manySide >= info.oneSide) return 'fact';
  if (info.oneSide > info.manySide) return 'dimension';
  return 'other';
}

function analyze(schema: ParsedSchema): TableInfo[] {
  const byName = new Map<string, TableInfo>();
  const infos = schema.tables.map((table, index): TableInfo => {
    const info: TableInfo = {
      table,
      index,
      columns: table.columns.filter((column) => !isRowNumberColumn(column.name)),
      joinColumns: new Set(),
      oneSide: 0,
      manySide: 0,
      kind: 'other',
    };
    if (!byName.has(table.name)) byName.set(table.name, info);
    return info;
  });
  for (const relationship of schema.relationships) {
    const many = byName.get(relationship.many.table);
    const one = byName.get(relationship.one.table);
    if (many) {
      many.manySide++;
      many.joinColumns.add(relationship.many.column);
    }
    if (one) {
      one.oneSide++;
      one.joinColumns.add(relationship.one.column);
    }
  }
  for (const info of infos) info.kind = kindOf(info);
  return infos;
}

/** The fact tables with many columns, the most connected first (ties keep the schema's order). */
function largeFacts(schema: ParsedSchema): TableInfo[] {
  return analyze(schema)
    .filter((info) => info.kind === 'fact' && info.columns.length >= WIDE_FACT_COLUMNS)
    .sort((a, b) => b.oneSide + b.manySide - (a.oneSide + a.manySide) || a.index - b.index);
}

/** Number of fact tables that are large (many columns): what ModelSignals calls `tables.facts`. */
export function countLargeFacts(schema: ParsedSchema): number {
  return largeFacts(schema).length;
}

/**
 * The names of those tables: what the measure logic query takes for the large tables of the model, since the app
 * has no row counts.
 */
export function largeFactTables(schema: ParsedSchema): string[] {
  return largeFacts(schema).map((info) => info.table.name);
}

/** Visible columns of the schema: the hidden RowNumber column of every table is not counted. */
export function countVisibleColumns(schema: ParsedSchema): number {
  return schema.tables.reduce((sum, table) => sum + table.columns.filter((c) => !isRowNumberColumn(c.name)).length, 0);
}

export function countMeasures(schema: ParsedSchema): number {
  return schema.tables.reduce((sum, table) => sum + table.measures.length, 0);
}

/* ----------------------------------------------------------------------------------------- *
 * Ranking
 * ----------------------------------------------------------------------------------------- */

/** A table that only holds measures: the home of what the agent will call, and cheap to list. */
const isMeasureTable = (info: TableInfo) => info.table.measures.length > 0 && info.columns.length === 0;

function compareTables(a: TableInfo, b: TableInfo): number {
  const aHome = isMeasureTable(a);
  const bHome = isMeasureTable(b);
  if (aHome !== bHome) return aHome ? -1 : 1;
  if (aHome) return b.table.measures.length - a.table.measures.length || a.index - b.index;
  return (
    b.oneSide + b.manySide - (a.oneSide + a.manySide) ||
    b.table.measures.length - a.table.measures.length ||
    b.columns.length - a.columns.length ||
    a.index - b.index
  );
}

const KEY_WORD = /(?:^|[\s_.-])(?:id|key|code|guid)$/i;
const KEY_CAMEL = /[a-z0-9](?:Id|ID|Key|KEY|Code|CODE|Guid|GUID)$/;
const DATE_NAME = /date|month|year|quarter|week|period/i;
const DATE_TYPE = /^date/i;
/** Columns a question filters or groups by: what the thing is called, what kind it is. */
const LABEL_NAME = /name|title|label|descr|kind|type|categor|status|region|country|city|state|segment|group/i;

function isKeyOrDate(column: SchemaColumn, joinColumns: ReadonlySet<string>): boolean {
  return (
    joinColumns.has(column.name) ||
    KEY_WORD.test(column.name) ||
    KEY_CAMEL.test(column.name) ||
    DATE_TYPE.test(column.type) ||
    DATE_NAME.test(column.name)
  );
}

function pickColumns(info: TableInfo, limit: number): SchemaColumn[] {
  if (limit <= 0) return [];
  const lead: SchemaColumn[] = [];
  const rest: SchemaColumn[] = [];
  for (const column of info.columns) (isKeyOrDate(column, info.joinColumns) ? lead : rest).push(column);
  // Join keys first, then the other keys and dates; among the rest, names and kinds before the plain columns.
  // Both sorts are stable, so the model's own order decides within a group.
  lead.sort((a, b) => Number(info.joinColumns.has(b.name)) - Number(info.joinColumns.has(a.name)));
  rest.sort((a, b) => Number(LABEL_NAME.test(b.name)) - Number(LABEL_NAME.test(a.name)));

  const leading = lead.slice(0, Math.ceil(limit / 2));
  const others = rest.slice(0, limit - leading.length);
  const spare = lead.slice(leading.length, leading.length + (limit - leading.length - others.length));
  return [...leading, ...others, ...spare];
}

function pickRelationships(schema: ParsedSchema, shown: ReadonlySet<string>, limit: number): { lines: string[]; total: number } {
  const seen = new Set<string>();
  const entries: { line: string; rank: number }[] = [];
  for (const relationship of schema.relationships) {
    const line = `${relationship.many.table}[${relationship.many.column}] -> ${relationship.one.table}[${relationship.one.column}]${
      relationship.bothDirections ? ' (filters both ways)' : ''
    }`;
    if (seen.has(line)) continue;
    seen.add(line);
    const rank = Number(!shown.has(relationship.many.table)) + Number(!shown.has(relationship.one.table));
    entries.push({ line: line.length > 200 ? `${line.slice(0, 199)}…` : line, rank });
  }
  // Array.prototype.sort is stable: the schema's order is kept within a rank.
  entries.sort((a, b) => a.rank - b.rank);
  return { lines: entries.slice(0, limit).map((entry) => entry.line), total: entries.length };
}

const shortFormat = (format: string | null) => (format !== null && format.length <= 40 ? format : null);

/**
 * Where the storage modes come from: one mode that every table has, the mode of each table by lower-cased name
 * (a table the answer did not list gets null), or null when the schema does not say.
 */
export type StorageModes = string | ReadonlyMap<string, string> | null;

export function modeOf(modes: StorageModes, tableName: string): string | null {
  if (modes === null || typeof modes === 'string') return modes;
  return modes.get(tableName.toLowerCase()) ?? null;
}

/**
 * The tables whose rows are worth counting, the likeliest to be large first: facts (the most connected first),
 * then the rest. A table that only holds measures has no rows to count.
 */
export function tablesByLikelySize(schema: ParsedSchema): string[] {
  const rank: Record<TableKind, number> = { fact: 0, other: 1, dimension: 2 };
  return analyze(schema)
    .filter((info) => !isMeasureTable(info))
    .sort(
      (a, b) =>
        rank[a.kind] - rank[b.kind] ||
        b.oneSide + b.manySide - (a.oneSide + a.manySide) ||
        b.columns.length - a.columns.length ||
        a.index - b.index
    )
    .map((info) => info.table.name);
}

/** The outline within `limits`. The schema alone does not say what storage mode a table is in: `storageModes` does. */
export function buildOutline(schema: ParsedSchema, limits: OutlineLimits, storageModes: StorageModes = null): ModelOutline {
  const infos = analyze(schema);
  const ranked = [...infos].sort(compareTables);
  const shown = ranked.slice(0, limits.tables);
  const shownNames = new Set(shown.map((info) => info.table.name));

  const tables = shown.map((info) => ({
    name: info.table.name,
    kind: info.kind,
    storageMode: modeOf(storageModes, info.table.name),
    columnCount: info.columns.length,
    columns: pickColumns(info, limits.columns).map((column) => ({ name: column.name, type: column.type })),
    measureCount: info.table.measures.length,
  }));

  const measureTables = infos
    .filter((info) => info.table.measures.length > 0)
    .sort((a, b) => b.table.measures.length - a.table.measures.length || a.index - b.index);
  const measures: ModelOutline['measures'] = [];
  for (const info of measureTables) {
    for (const measure of info.table.measures) {
      if (measures.length >= limits.measures) break;
      measures.push({ name: measure.name, table: info.table.name, format: limits.formats ? shortFormat(measure.format) : null });
    }
  }

  const relationships = pickRelationships(schema, shownNames, limits.relationships);

  return {
    modelName: schema.modelName ?? 'Semantic model',
    workspaceName: null,
    tables,
    measures,
    relationships: relationships.lines,
    hasCustomInstructions: schema.hasCustomInstructions,
    verifiedAnswers: schema.verifiedAnswers,
    truncated:
      shown.length < infos.length || measures.length < countMeasures(schema) || relationships.lines.length < relationships.total,
  };
}

/**
 * What each table is (a fact, a dimension, neither), how many relationships it takes part in and whether it only holds
 * measures, in the schema's order. The same reading as the outline, for code that needs every table and not a cut.
 */
export function tableRoles(schema: ParsedSchema): { name: string; kind: TableKind; connections: number; measureTable: boolean; columns: SchemaColumn[] }[] {
  return analyze(schema).map((info) => ({
    name: info.table.name,
    kind: info.kind,
    connections: info.oneSide + info.manySide,
    measureTable: isMeasureTable(info),
    columns: info.columns,
  }));
}

/**
 * The largest level of detail whose outline `fits`. The caller measures the whole result, because the outline
 * shares its budget with the profile. When nothing fits, the smallest level is returned.
 */
export function fitOutline(
  schema: ParsedSchema,
  storageModes: StorageModes,
  fits: (outline: ModelOutline) => boolean
): ModelOutline {
  for (const level of FIT_LEVELS) {
    const outline = buildOutline(schema, level, storageModes);
    if (fits(outline)) return outline;
  }
  return buildOutline(schema, FIT_LEVELS[FIT_LEVELS.length - 1], storageModes);
}
