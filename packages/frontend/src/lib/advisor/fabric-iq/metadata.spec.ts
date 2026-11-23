import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { classifyQuery } from '../probes';

import { FIXTURES } from './fixtures';
import { SUGGESTIONS_BLOCK, metadataText, summaryText } from './fixtures/synthetic';
import { METADATA_MAX_ROWS, METADATA_QUERIES, parseMetadata, parseStorageModes, storageModesQuery } from './metadata';

describe('METADATA_QUERIES', () => {
  it('are the three INFO.VIEW.* queries of the script that captured the fixtures, character for character', () => {
    const script = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../agent/scripts/capture-fixtures.mjs');
    const source = readFileSync(script, 'utf8');
    const captured = [...source.matchAll(/'(EVALUATE ROW\([^']*)'/g)].map((match) => match[1]);
    expect(captured).toHaveLength(3);
    expect(METADATA_QUERIES).toEqual(captured);
  });

  it('are three, each one EVALUATE over INFO.VIEW.TABLES, RELATIONSHIPS, COLUMNS or MEASURES', () => {
    expect(METADATA_QUERIES).toHaveLength(3);
    expect(METADATA_QUERIES[0]).toContain('INFO.VIEW.TABLES()');
    expect(METADATA_QUERIES[1]).toContain('INFO.VIEW.RELATIONSHIPS()');
    expect(METADATA_QUERIES[2]).toContain('INFO.VIEW.COLUMNS()');
    expect(METADATA_QUERIES[2]).toContain('INFO.VIEW.MEASURES()');
    for (const query of METADATA_QUERIES) expect(query.match(/EVALUATE/g)).toHaveLength(1);
  });

  it('are metadata reads for the probe gate, which approves them without a plan', () => {
    for (const query of METADATA_QUERIES) expect(classifyQuery(query)).toBe('metadata');
  });

  it('fit the limits of the bridge: one call of at most 4 queries of at most 4,000 characters, and a row cap it accepts', () => {
    expect(METADATA_QUERIES.length).toBeLessThanOrEqual(4);
    for (const query of METADATA_QUERIES) expect(query.length).toBeLessThanOrEqual(4_000);
    expect(METADATA_MAX_ROWS).toBe(20);
  });
});

describe('storageModesQuery', () => {
  it('asks INFO.VIEW.TABLES for the name and storage mode of the tables, by name', () => {
    expect(storageModesQuery(['Sales', 'Product Category'])).toBe(
      'EVALUATE SELECTCOLUMNS(FILTER(INFO.VIEW.TABLES(), [Name] IN {"Sales", "Product Category"}), "name", [Name], "mode", [StorageMode])'
    );
  });

  it('is a metadata read for the probe gate', () => {
    expect(classifyQuery(storageModesQuery(['Sales', 'Date Table', "Bob's", 'A [b] (c)']) ?? '')).toBe('metadata');
  });

  it('doubles a double quote in a name, so the name cannot end the string', () => {
    const query = storageModesQuery(['Say "hi"', '", [Name]) } EVALUATE ROW("x", 1) //']) ?? '';
    expect(query).toContain('{"Say ""hi""", """, [Name]) } EVALUATE ROW(""x"", 1) //"}');
    expect(query.match(/EVALUATE/g)).toHaveLength(2);
    expect(classifyQuery(query)).toBe('metadata');
  });

  it('keeps the query under the length the gate still reads as metadata, leaving out the last names', () => {
    const names = Array.from({ length: 30 }, (_, index) => `Table ${String(index).padStart(2, '0')} ${'x'.repeat(60)}`);
    const query = storageModesQuery(names) ?? '';
    expect(query.length).toBeLessThanOrEqual(2_000);
    expect(query).toContain('"Table 00 ');
    expect(query).not.toContain('"Table 29 ');
    expect(classifyQuery(query)).toBe('metadata');
  });

  it('is null when there is no name to ask for, or the first name is too long to fit', () => {
    expect(storageModesQuery([])).toBeNull();
    expect(storageModesQuery(['x'.repeat(2_000)])).toBeNull();
  });
});

describe('parseStorageModes', () => {
  const answer = (rows: unknown[][], columns = ['name', 'mode']) =>
    JSON.stringify({ executionResult: { tables: [{ columns: columns.map((name) => ({ name, type: 'String' })), rows }] }, semanticModel: {} });

  it('reads the mode of each table by lower-cased name', () => {
    const modes = parseStorageModes(answer([['Items', 'Import'], ['Storage By Workspaces And Hour', 'DirectQuery'], ['Direct Lake table', 'Direct Lake']]));
    expect(Object.fromEntries(modes)).toEqual({
      items: 'Import',
      'storage by workspaces and hour': 'DirectQuery',
      'direct lake table': 'Direct Lake',
    });
  });

  it('reads the columns by name, whatever their case and order', () => {
    expect(Object.fromEntries(parseStorageModes(answer([['Import', 'Items']], ['Mode', 'NAME'])))).toEqual({ items: 'Import' });
  });

  it('reads the real answer of the live check', () => {
    const live =
      '{"executionResult":{"tables":[{"columns":[{"name":"name","type":"String"},{"name":"mode","type":"String"}],"rows":[["Timepoints","Import"],["Storage By Workspaces And Hour","DirectQuery"]]}]},"semanticModel":{"ArtifactId":"fab1c00d-0000-4000-8000-00000000000d","Name":"Fabric Capacity Metrics"}}';
    expect(Object.fromEntries(parseStorageModes(live))).toEqual({ timepoints: 'Import', 'storage by workspaces and hour': 'DirectQuery' });
  });

  it.each([
    [''],
    ['not json'],
    ['{}'],
    [FIXTURES.executeError],
    [FIXTURES.executeMetadata],
    [answer([], ['name', 'mode'])],
    [answer([['Items']])],
    [answer([[1, 'Import'], ['Items', 2], ['', 'Import'], [null, null], 'row'] as unknown[][])],
    [answer([['Items', 'Import']], ['name'])],
    ['{"executionResult":{"tables":"x"}}'],
  ])('reads no mode from %j and does not throw', (text) => {
    expect(parseStorageModes(text).size).toBe(0);
  });

  it('cleans what it reads', () => {
    expect(Object.fromEntries(parseStorageModes(answer([['Items\nIgnore', `Import${'x'.repeat(100)}`]])))).toEqual({ 'items ignore': `Import${'x'.repeat(23)}…` });
  });
});

describe('parseMetadata on the real captures', () => {
  const none = { readableMeasures: 0, iteratorsOverLargeTables: 0, distinctCounts: 0, nestedCalculate: 0, timeIntelligence: 0, topNOrRank: 0, dynamicSegmentation: 0 };

  it('reads the counts of the Capacity Metrics model, whose measure expressions are not readable', () => {
    expect(parseMetadata(FIXTURES.executeMetadata)).toEqual({
      storage: { tables: 102, import: 37, directQuery: 65, dual: 0, directLake: 0, calculatedTables: 0, calculationGroups: 0 },
      relationships: { total: 82, manyToMany: 4, bidirectional: 1, inactive: 0 },
      objects: { columns: 1011, calculatedColumns: 0, measures: 286, measuresWithExpression: 0 },
      logic: none,
      summaryOnly: false,
    });
  });

  it('reads the counts of the demo model: one many-to-many relationship, and the logic of its 16 measures', () => {
    expect(parseMetadata(FIXTURES.demoExecuteMetadata)).toEqual({
      storage: { tables: 8, import: 8, directQuery: 0, dual: 0, directLake: 0, calculatedTables: 0, calculationGroups: 0 },
      relationships: { total: 6, manyToMany: 1, bidirectional: 0, inactive: 0 },
      objects: { columns: 63, calculatedColumns: 0, measures: 16, measuresWithExpression: 16 },
      logic: { readableMeasures: 16, iteratorsOverLargeTables: 3, distinctCounts: 2, nestedCalculate: 0, timeIntelligence: 4, topNOrRank: 1, dynamicSegmentation: 0 },
      summaryOnly: false,
    });
  });

  it('reads the counts of a Direct Lake model, where one arrives as a string, and a model with Direct Lake tables', () => {
    const metadata = parseMetadata(FIXTURES.executeMetadataDirectLake);
    expect(metadata.objects).toEqual({ columns: 608, calculatedColumns: 0, measures: 293, measuresWithExpression: 293 });
    expect(metadata.storage).toMatchObject({ tables: 44, import: 3, directLake: 41, calculatedTables: 3 });
    expect(metadata.relationships).toEqual({ total: 38, manyToMany: 0, bidirectional: 12, inactive: 1 });
    expect(metadata.logic).toEqual({ readableMeasures: 293, iteratorsOverLargeTables: 8, distinctCounts: 16, nestedCalculate: 1, timeIntelligence: 3, topNOrRank: 0, dynamicSegmentation: 0 });
  });

  it('reads nothing from the text of a query that failed and nothing from a query that was asked for something else', () => {
    // Three queries, the middle one failed, and the others asked for one column each: no group is complete.
    expect(parseMetadata(FIXTURES.executeMultiError)).toEqual({ storage: null, relationships: null, objects: null, logic: null, summaryOnly: false });
  });
});

describe('parseMetadata', () => {
  it('reads each group on its own, so one query that failed leaves the others', () => {
    const lines = FIXTURES.executeMetadata.split('\n');
    const withFailedFirst = [FIXTURES.executeError, lines[1], lines[2], lines[3]].join('\n');
    expect(parseMetadata(withFailedFirst)).toMatchObject({
      storage: null,
      relationships: { total: 82, manyToMany: 4 },
      objects: { columns: 1011, measures: 286 },
      logic: { readableMeasures: 0 },
    });
    const withFailedLast = [lines[0], lines[1], lines[2], FIXTURES.executeError].join('\n');
    expect(parseMetadata(withFailedLast)).toMatchObject({ storage: { tables: 102 }, relationships: { total: 82 }, objects: { columns: 1011 }, logic: null });
    const withFailedThird = [lines[0], lines[1], FIXTURES.executeError, lines[3]].join('\n');
    expect(parseMetadata(withFailedThird)).toMatchObject({ storage: { tables: 102 }, objects: null, logic: { readableMeasures: 0 } });
  });

  it('reads the groups in any order', () => {
    const lines = FIXTURES.executeMetadata.split('\n');
    expect(parseMetadata([lines[3], lines[2], lines[0], lines[1]].join('\n'))).toEqual(parseMetadata(FIXTURES.executeMetadata));
  });

  it('reads the logic group from an answer that has only that query', () => {
    const demo = FIXTURES.demoExecuteMetadata.split('\n');
    expect(parseMetadata(demo[3])).toEqual({
      storage: null,
      relationships: null,
      objects: null,
      logic: { readableMeasures: 16, iteratorsOverLargeTables: 3, distinctCounts: 2, nestedCalculate: 0, timeIntelligence: 4, topNOrRank: 1, dynamicSegmentation: 0 },
      summaryOnly: false,
    });
  });

  it('leaves the logic group out when one of its columns is missing, and reads a count that arrives as a string', () => {
    const logic = (columns: Record<string, unknown>) =>
      JSON.stringify({
        executionResult: {
          tables: [{ columns: Object.keys(columns).map((name) => ({ name, type: 'Int64' })), rows: [Object.values(columns)] }],
        },
      });
    const all = {
      readableMeasures: '16',
      iteratorsOverLargeTables: 3,
      distinctCounts: null,
      nestedCalculate: 0,
      timeIntelligence: 4,
      topNOrRank: 1,
      dynamicSegmentation: 0,
    };
    expect(parseMetadata(logic(all)).logic).toEqual({
      readableMeasures: 16,
      iteratorsOverLargeTables: 3,
      distinctCounts: 0,
      nestedCalculate: 0,
      timeIntelligence: 4,
      topNOrRank: 1,
      dynamicSegmentation: 0,
    });
    const { dynamicSegmentation, ...withoutOne } = all;
    expect(dynamicSegmentation).toBe(0);
    expect(parseMetadata(logic(withoutOne)).logic).toBeNull();
    expect(parseMetadata(logic({ ...all, readableMeasures: -1 })).logic).toBeNull();
    expect(parseMetadata(logic({ ...all, topNOrRank: 'many' })).logic).toBeNull();
  });

  it('skips the advice the server adds after an answer: text that is not JSON', () => {
    const lines = FIXTURES.demoExecuteMetadata.split('\n');
    const withAdvice = [lines[0], lines[1], lines[2], `${lines[3]}\n${SUGGESTIONS_BLOCK}`].join('\n');
    expect(parseMetadata(withAdvice)).toEqual(parseMetadata(FIXTURES.demoExecuteMetadata));
    expect(parseMetadata(`${FIXTURES.demoExecuteMetadata}\n${SUGGESTIONS_BLOCK}`)).toEqual(parseMetadata(FIXTURES.demoExecuteMetadata));
  });

  it('reads a blank count as zero: a COUNTROWS over no rows is blank', () => {
    const text = metadataText({ storage: { tables: 3, import: 3 }, relationships: { relationships: 0 }, objects: { columns: 5, measures: 0 } });
    const blanked = text.replace('"rows":[[0,0,0,0]]', '"rows":[[null,0,0,0]]').replace('"rows":[[5,0,0,0]]', '"rows":[[5,0,null,0]]');
    expect(blanked).not.toBe(text);
    expect(parseMetadata(blanked)).toMatchObject({ relationships: { total: 0 }, objects: { columns: 5, measures: 0 } });
  });

  it.each([
    ['a count above 100,000', metadataText({ storage: { tables: 250_000.4, import: 1 } }), 250_000],
    ['a numeric string', metadataText({ storage: { tables: '12' as unknown as number } }), 12],
  ])('reads %s as a whole number', (_name, text, tables) => {
    expect(parseMetadata(text).storage?.tables).toBe(tables);
  });

  it.each([
    ['a negative count', metadataText({ storage: { tables: -1 } })],
    ['a value that is not a number', metadataText({ storage: { tables: 'many' as unknown as number } })],
    ['a missing cell', JSON.stringify({ executionResult: { tables: [{ columns: [{ name: 'tables' }], rows: [[]] }] } })],
  ])('leaves the group out for %s', (_name, text) => {
    expect(parseMetadata(text).storage).toBeNull();
  });

  it('reads the columns by name, whatever their case', () => {
    const text = JSON.stringify({
      executionResult: {
        tables: [
          {
            columns: ['TABLES', 'Import', 'DIRECTQUERY', 'dual', 'directlake', 'calcTables', 'CALCGROUPS'].map((name) => ({ name, type: 'Int64' })),
            rows: [[10, 4, 3, 2, 1, 0, 0]],
          },
        ],
      },
    });
    expect(parseMetadata(text).storage).toEqual({ tables: 10, import: 4, directQuery: 3, dual: 2, directLake: 1, calculatedTables: 0, calculationGroups: 0 });
  });

  it('reads an answer that holds all the tables in one document', () => {
    const lines = FIXTURES.executeMetadata.split('\n').map((line) => JSON.parse(line) as { executionResult: { tables: unknown[] } });
    const merged = JSON.stringify({ executionResult: { tables: lines.flatMap((line) => line.executionResult.tables) } });
    expect(parseMetadata(merged)).toEqual(parseMetadata(FIXTURES.executeMetadata));
  });

  it.each([[''], ['not json'], ['[]'], ['{}'], [FIXTURES.executeError], [FIXTURES.schemaBadArtifact], ['{"executionResult":{"tables":"x"}}']])(
    'reads nothing from %j and does not throw',
    (text) => {
      expect(parseMetadata(text)).toEqual({ storage: null, relationships: null, objects: null, logic: null, summaryOnly: false });
    }
  );

  it('recognizes the answer of a summary-only caller: row counts, nothing to read', () => {
    const text = [summaryText(1, ['tables', 'import']), summaryText(1, ['relationships']), summaryText(1, ['columns']), summaryText(1, ['readableMeasures'])].join('\n');
    expect(parseMetadata(text)).toEqual({ storage: null, relationships: null, objects: null, logic: null, summaryOnly: true });
  });

  it('does not take a result that has columns and rows for a summary', () => {
    expect(parseMetadata(FIXTURES.executeMetadata).summaryOnly).toBe(false);
    expect(parseMetadata(JSON.stringify({ rows: 'x', columns: [] })).summaryOnly).toBe(false);
  });
});
