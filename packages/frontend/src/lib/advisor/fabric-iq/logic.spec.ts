import { describe, expect, it } from 'vitest';

import { FIXTURES } from './fixtures';
import { ITERATOR_FUNCTIONS, ITS_FUNCTIONS, LOGIC_QUERY_MAX_CHARS, MAX_LARGE_TABLES, MEMBER_ITERATORS, measureLogicQuery } from './logic';
import { largeFactTables } from './outline';
import { parseSchema } from './schema';

const COLUMNS = ['readableMeasures', 'iteratorsOverLargeTables', 'distinctCounts', 'nestedCalculate', 'timeIntelligence', 'topNOrRank', 'dynamicSegmentation'];

/** The table names the query looks for in the iterators, as the strings of its list of names. */
function namesIn(query: string): string[] {
  const marker = 'VAR f = [Value] RETURN SUMX({';
  const start = query.indexOf(marker);
  if (start < 0) return [];
  const list = query.slice(start + marker.length, query.indexOf('}', start + marker.length));
  return [...list.matchAll(/"((?:[^"]|"")*)"/g)].map((match) => match[1].replace(/""/g, '"'));
}

describe('measureLogicQuery', () => {
  const query = measureLogicQuery(['Sales']);

  it('is one DEFINE and one EVALUATE: a row of the seven counts, in the order of the metadata fields', () => {
    expect(query.match(/\bDEFINE\b/g)).toHaveLength(1);
    expect(query.match(/\bEVALUATE\b/g)).toHaveLength(1);
    const names = [...query.matchAll(/"(readableMeasures|iteratorsOverLargeTables|distinctCounts|nestedCalculate|timeIntelligence|topNOrRank|dynamicSegmentation)",/g)].map(
      (match) => match[1]
    );
    expect(names).toEqual(COLUMNS);
  });

  it('keeps the VARs in a DEFINE block, because the server advises against putting them under EVALUATE', () => {
    expect(query.startsWith('DEFINE VAR m = ')).toBe(true);
    expect(query).not.toMatch(/EVALUATE\s+VAR/);
  });

  it('reads the measures through INFO.VIEW.MEASURES only, and only those with an expression', () => {
    expect(query.match(/INFO\./g)).toHaveLength(1);
    expect(query).toContain('FILTER(INFO.VIEW.MEASURES(), NOT ISBLANK([Expression]))');
  });

  it('sends back counts only: every column of the row is a COUNTROWS or a number, and the expression is never a column', () => {
    const row = query.slice(query.indexOf('EVALUATE ROW('));
    expect(row).not.toMatch(/"x"|\[Expression\]|\[Name\]/);
    for (const name of COLUMNS) expect(row).toContain(`"${name}", `);
    expect(row.match(/COUNTROWS\(/g)?.length).toBe(COLUMNS.length);
  });

  it('reads each expression without spaces, tabs, line breaks and no-break spaces, in upper case', () => {
    expect(query).toContain(
      'UPPER(SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(SUBSTITUTE([Expression], " ", ""), UNICHAR(9), ""), UNICHAR(10), ""), UNICHAR(13), ""), UNICHAR(160), ""))'
    );
  });

  it('looks for every function it counts, with its opening parenthesis', () => {
    for (const name of ITERATOR_FUNCTIONS) expect(query, name).toContain(`"${name}("`);
    for (const name of ITS_FUNCTIONS) expect(query, name).toContain(`"${name}"`);
    for (const name of MEMBER_ITERATORS) expect(query, name).toContain(`"${name}"`);
    for (const text of ['DISTINCTCOUNT(', 'DISTINCTCOUNTNOBLANK(', 'CALCULATE(', 'TOPN(', 'RANKX(', 'RANK(', 'IF(', 'SWITCH(', 'FILTER(']) {
      expect(query, text).toContain(`"${text}"`);
    }
  });

  it('counts measures, not occurrences: each count is a COUNTROWS over a FILTER of the measures', () => {
    for (const name of COLUMNS.slice(1)) {
      expect(query, name).toMatch(new RegExp(`"${name}", COALESCE\\(COUNTROWS\\(FILTER\\(m, `));
    }
  });

  it('is the same every time', () => {
    expect(measureLogicQuery(['Sales', 'Product'])).toBe(measureLogicQuery(['Sales', 'Product']));
  });
});

describe('the large tables in the query', () => {
  it('are named in upper case without spaces, bare and quoted, because that is how an expression reads once it is normalized', () => {
    expect(namesIn(measureLogicQuery(['Fact Sales', 'Sales']))).toEqual(['FACTSALES', "'FACTSALES'", 'SALES', "'SALES'"]);
  });

  it('go into the query with an apostrophe doubled, as DAX writes it, and a double quote doubled, so a name cannot end the string', () => {
    const names = namesIn(measureLogicQuery(["Bob's Sales", 'Say "hi"']));
    expect(names).toEqual(["BOB'SSALES", "'BOB''SSALES'", 'SAY"HI"', "'SAY\"HI\"'"]);
    const query = measureLogicQuery(['Say "hi" ")) EVALUATE ROW("x", 1) //']);
    expect(query.match(/\bEVALUATE\b/g)).toHaveLength(1);
    expect(query).toContain('""HI""');
  });

  it('are left out of the iterator count when there are none: the count is the number 0, not a search for nothing', () => {
    for (const none of [[], [''], ['   ']]) {
      const query = measureLogicQuery(none);
      expect(query).toContain('"iteratorsOverLargeTables", 0,');
      expect(query).not.toContain('VAR f = [Value]');
    }
    expect(measureLogicQuery(['Sales'])).toContain('VAR f = [Value]');
  });

  it('are at most 12, the first ones: the best connected', () => {
    const tables = Array.from({ length: 20 }, (_, index) => `Table${String(index).padStart(2, '0')}`);
    const names = namesIn(measureLogicQuery(tables));
    expect(MAX_LARGE_TABLES).toBe(12);
    expect(names).toHaveLength(24);
    expect(names).toContain('TABLE11');
    expect(names).not.toContain('TABLE12');
  });

  it('are not named twice when two spell the same once the spaces are gone', () => {
    expect(namesIn(measureLogicQuery(['Fact Sales', 'FactSales', 'fact sales']))).toEqual(['FACTSALES', "'FACTSALES'"]);
  });

  it('fit in what the bridge takes: a table that would take the query over the limit is left out, and a shorter one after it can still fit', () => {
    const long = Array.from({ length: 12 }, (_, index) => `${String(index).padStart(2, '0')}${'x'.repeat(118)}`);
    const query = measureLogicQuery([...long, 'Short']);
    expect(query.length).toBeLessThanOrEqual(LOGIC_QUERY_MAX_CHARS);
    expect(LOGIC_QUERY_MAX_CHARS).toBeLessThan(4_000);
    const names = namesIn(query);
    expect(names.length).toBeGreaterThan(0);
    expect(names.length).toBeLessThan(24);
    const fitted = measureLogicQuery(['x'.repeat(5_000), 'Short']);
    expect(namesIn(fitted)).toEqual(['SHORT', "'SHORT'"]);
    expect(fitted.length).toBeLessThanOrEqual(LOGIC_QUERY_MAX_CHARS);
  });

  it('give a query under the limit for the real Capacity Metrics model, which has 34 large fact tables', () => {
    const parsed = parseSchema(FIXTURES.schemaCapacityMetrics);
    if (!parsed.ok) throw new Error('the Capacity Metrics fixture must parse');
    const query = measureLogicQuery(largeFactTables(parsed.schema));
    expect(query.length).toBeLessThanOrEqual(LOGIC_QUERY_MAX_CHARS);
    expect(namesIn(query).length).toBeGreaterThan(0);
  });
});
