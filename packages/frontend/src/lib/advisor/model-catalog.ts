/**
 * What the app knows of a model's names: every table, its columns and measures, and which tables are facts and which
 * are dimensions. The advisor writes test queries from an outline cut to a few KB; the app checks those queries
 * against this whole list, so an invented table, column or measure is caught before anything runs.
 */
import type { ModelOutline } from './contracts';

export interface CatalogColumn {
  name: string;
  type: string;
}

export interface CatalogTable {
  name: string;
  /** Guessed from the relationships: the many side is a fact, the one side a dimension. */
  kind: 'fact' | 'dimension' | 'other';
  columns: CatalogColumn[];
  /** False when only some of the columns are listed: a column that is not listed may exist. */
  columnsComplete: boolean;
  measures: string[];
  /** Relationships the table takes part in. */
  connections: number;
  /** A table that only holds measures. */
  measureTable: boolean;
}

export interface ModelCatalog {
  modelName: string;
  tables: CatalogTable[];
  /** False when the tables or the measures listed are a cut of the model: a name that is not listed may exist. */
  complete: boolean;
}

const lower = (value: string) => value.trim().toLowerCase();

/** The words of a name written in camel case, snake case or with spaces. */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const DATE_WORDS = new Set(['date', 'datetime', 'day', 'month', 'year', 'quarter', 'week', 'period', 'fiscal', 'calendar', 'time', 'yearmonth']);

/** A column that holds a point in time: by its type, or by a word of its name. */
export function isDateColumn(column: CatalogColumn): boolean {
  return /date|time/i.test(column.type) || wordsOf(column.name).some((word) => DATE_WORDS.has(word));
}

export interface CatalogIndex {
  catalog: ModelCatalog;
  table(name: string): CatalogTable | undefined;
  /** The column, `unknown` when the table lists only some of its columns and this is not one of them, else undefined. */
  column(table: CatalogTable, name: string): CatalogColumn | 'unknown' | undefined;
  /** The measure and the table it lives in. */
  measure(name: string): { name: string; table: string } | undefined;
  /** The tables that have a column of this name. */
  tablesWithColumn(name: string): CatalogTable[];
  facts: CatalogTable[];
  dimensions: CatalogTable[];
  /** The most connected fact tables, at most three. */
  mainFacts: CatalogTable[];
  measureNames: string[];
  /** The model has at least one date column. */
  hasDates: boolean;
}

const byConnections = (a: CatalogTable, b: CatalogTable) => b.connections - a.connections || b.columns.length - a.columns.length;

export function indexCatalog(catalog: ModelCatalog): CatalogIndex {
  const tables = new Map<string, CatalogTable>();
  for (const table of catalog.tables) if (!tables.has(lower(table.name))) tables.set(lower(table.name), table);
  const measures = new Map<string, { name: string; table: string }>();
  for (const table of catalog.tables) {
    for (const name of table.measures) if (!measures.has(lower(name))) measures.set(lower(name), { name, table: table.name });
  }
  const withColumns = (table: CatalogTable) => table.columns.length > 0;
  const facts = catalog.tables.filter((t) => t.kind === 'fact' && withColumns(t)).sort(byConnections);
  const dimensions = catalog.tables.filter((t) => t.kind === 'dimension' && withColumns(t)).sort(byConnections);
  return {
    catalog,
    table: (name) => tables.get(lower(name)),
    column: (table, name) => table.columns.find((c) => lower(c.name) === lower(name)) ?? (table.columnsComplete ? undefined : 'unknown'),
    measure: (name) => measures.get(lower(name)),
    tablesWithColumn: (name) => catalog.tables.filter((t) => t.columns.some((c) => lower(c.name) === lower(name))),
    facts,
    dimensions,
    mainFacts: facts.slice(0, 3),
    measureNames: [...measures.values()].map((m) => m.name),
    hasDates: catalog.tables.some((t) => t.columns.some(isDateColumn)),
  };
}

/** A catalog from an outline: the cut the advisor was given. Used where no full schema was read, and in tests. */
export function catalogFromOutline(outline: ModelOutline): ModelCatalog {
  const connections = new Map<string, number>();
  for (const line of outline.relationships) {
    for (const match of line.matchAll(/(?:^|-> |\s)([^[\]]+?)\[/g)) {
      const name = match[1].trim();
      if (name) connections.set(lower(name), (connections.get(lower(name)) ?? 0) + 1);
    }
  }
  const tables: CatalogTable[] = outline.tables.map((t) => ({
    name: t.name,
    kind: t.kind,
    columns: t.columns.map((c) => ({ name: c.name, type: c.type })),
    columnsComplete: t.columns.length >= t.columnCount,
    measures: outline.measures.filter((m) => lower(m.table) === lower(t.name)).map((m) => m.name),
    connections: connections.get(lower(t.name)) ?? 0,
    measureTable: t.measureCount > 0 && t.columnCount === 0,
  }));
  return { modelName: outline.modelName, tables, complete: !outline.truncated };
}
