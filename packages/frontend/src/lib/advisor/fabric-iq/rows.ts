/**
 * Row counts: the one size of a model the app can read.
 *
 * The storage views (INFO.STORAGETABLES and the partition views) answer "access denied" to everyone but a model
 * admin, the owner of the workspace included. COUNTROWS of a table is an ordinary query that anyone who can query
 * the model can run. It is cheap on an Import, Dual or Direct Lake table, and it is never sent to a DirectQuery
 * table, where it would query the data source (the caller decides which tables to ask for).
 *
 * One ROW() per query with one column per table. The columns are named t0, t1, ... by the position of the table in
 * the whole request: not by table name, which can hold any character, and not by position in the query, which would
 * repeat across the up to four queries of a call. A table that fails to count answers -1 and is left out.
 */
import { splitParts, toCount } from './json';
import { readCells } from './metadata';

/** The bridge takes 4,000 characters per query. */
export const ROW_QUERY_MAX_CHARS = 3_900;
/** And four queries per call. */
export const ROW_MAX_QUERIES = 4;

const HEAD = 'EVALUATE ROW(';
const TAIL = ')';
const FRAME = HEAD.length + TAIL.length;

const tableRef = (name: string) => `'${name.replace(/'/g, "''")}'`;
const entry = (index: number, name: string) => `"t${index}", IFERROR(COALESCE(COUNTROWS(${tableRef(name)}), 0), -1)`;

export interface RowCountPlan {
  queries: string[];
  /** The tables the queries ask for, by the number of their alias (t0 is the first). */
  tables: string[];
}

/** The queries that count the given tables, in order, as many as fit in one call. The rest are not asked for. */
export function rowCountQueries(names: readonly string[]): RowCountPlan {
  const queries: string[] = [];
  const tables: string[] = [];
  let entries: string[] = [];
  let length = FRAME;

  const flush = () => {
    if (entries.length > 0) queries.push(`${HEAD}${entries.join(', ')}${TAIL}`);
    entries = [];
    length = FRAME;
  };

  for (const name of names) {
    const item = entry(tables.length, name);
    if (item.length + FRAME > ROW_QUERY_MAX_CHARS) continue;
    if (entries.length > 0 && length + item.length + 2 > ROW_QUERY_MAX_CHARS) {
      if (queries.length + 1 >= ROW_MAX_QUERIES) break;
      flush();
    }
    entries.push(item);
    tables.push(name);
    length += item.length + 2;
  }
  flush();
  return { queries, tables };
}

/** The rows of each table the answer counted, by table name. A table that failed, or that the answer lacks, is left out. */
export function parseRowCounts(text: string, tables: readonly string[]): Map<string, number> {
  const cells = new Map<string, unknown>();
  for (const part of splitParts(text)) {
    if ('json' in part) readCells(part.json, cells);
  }
  const rows = new Map<string, number>();
  tables.forEach((name, index) => {
    const count = toCount(cells.get(`t${index}`));
    if (count !== null) rows.set(name, count);
  });
  return rows;
}

export interface RowCounts {
  /** The counted table with the most rows. */
  largest: { name: string; rows: number };
  /** Rows of all the counted tables together. */
  total: number;
  counted: number;
}

/** The largest table and the total of the counted tables. Null when no table was counted. */
export function summarizeRows(counts: ReadonlyMap<string, number>): RowCounts | null {
  let largest: RowCounts['largest'] | null = null;
  let total = 0;
  for (const [name, rows] of counts) {
    total += rows;
    if (largest === null || rows > largest.rows) largest = { name, rows };
  }
  return largest === null ? null : { largest, total, counted: counts.size };
}
