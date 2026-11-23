import { describe, expect, it } from 'vitest';

import { ROW_MAX_QUERIES, ROW_QUERY_MAX_CHARS, parseRowCounts, rowCountQueries, summarizeRows } from './rows';

const answer = (cells: Record<string, unknown>) =>
  JSON.stringify({
    executionResult: {
      tables: [{ columns: Object.keys(cells).map((name) => ({ name, type: 'Int64' })), rows: [Object.values(cells)] }],
    },
    semanticModel: {},
  });

describe('rowCountQueries', () => {
  it('counts each table in one ROW, by an alias that is its position, and doubles a quote in a name', () => {
    const { queries, tables } = rowCountQueries(['Sales', "O'Brien [2]", 'Date']);
    expect(tables).toEqual(['Sales', "O'Brien [2]", 'Date']);
    expect(queries).toEqual([
      `EVALUATE ROW("t0", IFERROR(COALESCE(COUNTROWS('Sales'), 0), -1), "t1", IFERROR(COALESCE(COUNTROWS('O''Brien [2]'), 0), -1), "t2", IFERROR(COALESCE(COUNTROWS('Date'), 0), -1))`,
    ]);
  });

  it('asks for nothing when there is no table', () => {
    expect(rowCountQueries([])).toEqual({ queries: [], tables: [] });
  });

  it('splits a long list in queries the bridge accepts, numbering the aliases across them, and drops what does not fit in four', () => {
    const names = Array.from({ length: 400 }, (_, index) => `Table number ${index} ${'x'.repeat(60)}`);
    const { queries, tables } = rowCountQueries(names);
    expect(queries).toHaveLength(ROW_MAX_QUERIES);
    for (const query of queries) expect(query.length).toBeLessThanOrEqual(ROW_QUERY_MAX_CHARS);
    expect(tables.length).toBeGreaterThan(40);
    expect(tables.length).toBeLessThan(names.length);
    expect(tables).toEqual(names.slice(0, tables.length));
    const aliases = queries.flatMap((query) => [...query.matchAll(/"(t\d+)"/g)].map((match) => match[1]));
    expect(aliases).toEqual(tables.map((_, index) => `t${index}`));
  });

  it('leaves out a name too long for any query, without leaving a gap in the aliases', () => {
    const { queries, tables } = rowCountQueries(['A', 'x'.repeat(5_000), 'B']);
    expect(tables).toEqual(['A', 'B']);
    expect(queries[0]).toContain('"t1", IFERROR(COALESCE(COUNTROWS(\'B\')');
  });
});

describe('parseRowCounts', () => {
  const tables = ['Sales', 'Date', 'Product', 'Store'];

  it('reads the count of each table by its alias, across the answers of several queries', () => {
    const text = [answer({ t0: 214_865, t1: 766 }), answer({ t2: '20', t3: 0 })].join('\n');
    expect([...parseRowCounts(text, tables)]).toEqual([
      ['Sales', 214_865],
      ['Date', 766],
      ['Product', 20],
      ['Store', 0],
    ]);
  });

  it('leaves out a table that failed to count (-1), one that is not a number, and one the answer lacks', () => {
    const text = answer({ t0: 5, t1: -1, t2: 'many' });
    expect([...parseRowCounts(text, tables)]).toEqual([['Sales', 5]]);
  });

  it('keeps the answers that came when another query failed, and skips the text the server adds', () => {
    const text = [answer({ t0: 7 }), 'DAX query failed: the table was not found.', answer({ t2: 9 }), 'Suggestions: use SUMMARIZECOLUMNS.'].join('\n');
    expect([...parseRowCounts(text, tables)]).toEqual([
      ['Sales', 7],
      ['Product', 9],
    ]);
  });

  it('reads nothing from text that holds no answer', () => {
    expect(parseRowCounts('Welcome', tables).size).toBe(0);
    expect(parseRowCounts('', tables).size).toBe(0);
  });
});

describe('summarizeRows', () => {
  it('names the largest table and adds up the counted ones', () => {
    expect(summarizeRows(new Map([['Date', 766], ['Sales', 214_865], ['Store', 11]]))).toEqual({
      largest: { name: 'Sales', rows: 214_865 },
      total: 215_642,
      counted: 3,
    });
  });

  it('counts a model of empty tables, and says nothing when no table was counted', () => {
    expect(summarizeRows(new Map([['A', 0]]))).toEqual({ largest: { name: 'A', rows: 0 }, total: 0, counted: 1 });
    expect(summarizeRows(new Map())).toBeNull();
  });
});
