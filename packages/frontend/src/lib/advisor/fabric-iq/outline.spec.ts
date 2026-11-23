import { describe, expect, it } from 'vitest';

import { ModelOutlineSchema } from '../contracts';

import { FIXTURES } from './fixtures';
import { wideModel, schemaText, type SyntheticRelationship, type SyntheticSchema } from './fixtures/synthetic';
import {
  FIT_LEVELS,
  MAX_LIMITS,
  buildOutline,
  countLargeFacts,
  countMeasures,
  countVisibleColumns,
  fitOutline,
  largeFactTables,
  type OutlineLimits,
} from './outline';
import { parseSchema, type ParsedSchema } from './schema';

function schemaOf(input: string | SyntheticSchema): ParsedSchema {
  const result = parseSchema(typeof input === 'string' ? input : schemaText(input));
  if (!result.ok) throw new Error(`expected a schema, got ${result.reason}`);
  return result.schema;
}

const metrics = schemaOf(FIXTURES.schemaCapacityMetrics);
const everything: OutlineLimits = { tables: 1_000, columns: 1_000, measures: 1_000, relationships: 1_000, formats: true };
const kindsOf = (schema: ParsedSchema) => new Map(buildOutline(schema, everything).tables.map((table) => [table.name, table.kind]));

describe('buildOutline on the real Capacity Metrics capture', () => {
  const outline = buildOutline(metrics, MAX_LIMITS);

  it('stays within what the contract allows', () => {
    expect(outline.tables).toHaveLength(30);
    expect(outline.measures).toHaveLength(60);
    expect(outline.relationships).toHaveLength(40);
    for (const table of outline.tables) expect(table.columns.length).toBeLessThanOrEqual(14);
    expect(ModelOutlineSchema.safeParse(outline).success).toBe(true);
  });

  it('says it was cut, and still counts every column and measure of the tables it shows', () => {
    expect(outline.truncated).toBe(true);
    const items = outline.tables.find((table) => table.name === 'Items');
    expect(items).toMatchObject({ columnCount: 15, measureCount: 0 });
    expect(items?.columns).toHaveLength(14);
    expect(outline.tables.find((table) => table.name === 'All Measures')).toMatchObject({ columnCount: 0, measureCount: 256, columns: [] });
  });

  it('lists the table of measures first, then the tables that take part in the most relationships', () => {
    expect(outline.tables.slice(0, 6).map((table) => table.name)).toEqual([
      'All Measures',
      'Items',
      'Timepoints',
      'Capacities',
      'Datetime',
      'TimePoints2',
    ]);
  });

  it('lists measures from the table that holds the most of them, in the model order', () => {
    expect(outline.measures[0]).toEqual({ name: 'Count of background operations preview', table: 'All Measures', format: '0' });
    expect(outline.measures.every((measure) => measure.table === 'All Measures')).toBe(true);
  });

  it('writes relationships from the many side to the one side, the ones between listed tables first', () => {
    expect(outline.relationships[0]).toBe('Timepoints[Start of hour] -> Datetime[Hour Start]');
    const shown = new Set(outline.tables.map((table) => table.name));
    const between = (line: string) => {
      const [many, one] = line.split(' -> ').map((end) => end.slice(0, end.indexOf('[')));
      return shown.has(many) && shown.has(one);
    };
    const flags = outline.relationships.map(between);
    expect(flags.indexOf(false)).toBeGreaterThan(-1);
    expect(flags.slice(flags.indexOf(false)).every((flag) => !flag)).toBe(true);
  });

  it('has the same outline every time', () => {
    expect(buildOutline(schemaOf(FIXTURES.schemaCapacityMetrics), MAX_LIMITS)).toEqual(outline);
  });

  it('carries what the schema says about the author and the model', () => {
    expect(outline).toMatchObject({
      modelName: 'Fabric Capacity Metrics',
      workspaceName: null,
      hasCustomInstructions: false,
      verifiedAnswers: 0,
    });
  });
});

describe('what kind a table is', () => {
  const kinds = kindsOf(metrics);

  it('is a dimension when it is mostly on the one (PK) side of relationships', () => {
    for (const name of ['Datetime', 'Timepoints', 'Capacities', 'Items', 'Workspaces', 'Dates', 'TimePoints2', 'Items Operations']) {
      expect(kinds.get(name), name).toBe('dimension');
    }
  });

  it('is a fact when it is on the many (FK) side', () => {
    for (const name of ['CU Detail', 'Timepoint CU Detail', 'Storage By Workspaces And Day', 'Metrics By Item', 'System Events']) {
      expect(kinds.get(name), name).toBe('fact');
    }
  });

  it('is other when it takes part in no relationship', () => {
    expect(kinds.get('All Measures')).toBe('other');
  });

  it('is decided by the side a table is on more often, not by being on the many side once', () => {
    // Items is the one side of 18 relationships and the many side of one: it is the hub dimension.
    const schema = schemaOf({
      tables: [
        { name: 'Hub', columns: ['Key', 'Parent Key'] },
        { name: 'Parent', columns: ['Parent Key'] },
        ...Array.from({ length: 3 }, (_, index) => ({ name: `Leaf ${index}`, columns: ['Key'] })),
      ],
      relationships: [
        { many: ['Hub', 'Parent Key'], one: ['Parent', 'Parent Key'] },
        ...Array.from({ length: 3 }, (_, index): SyntheticRelationship => ({ many: [`Leaf ${index}`, 'Key'], one: ['Hub', 'Key'] })),
      ],
    });
    const result = kindsOf(schema);
    expect(result.get('Hub')).toBe('dimension');
    expect(result.get('Parent')).toBe('dimension');
    expect(result.get('Leaf 0')).toBe('fact');
  });

  it('counts a table that is on both sides equally as a fact: the many side wins a tie', () => {
    const schema = schemaOf({
      tables: [
        { name: 'Sales', columns: ['Product Key'] },
        { name: 'Product', columns: ['Product Key', 'Category Key'] },
        { name: 'Category', columns: ['Category Key'] },
      ],
      relationships: [
        { many: ['Sales', 'Product Key'], one: ['Product', 'Product Key'] },
        { many: ['Product', 'Category Key'], one: ['Category', 'Category Key'] },
      ],
    });
    expect(kindsOf(schema).get('Product')).toBe('fact');
    expect(kindsOf(schema).get('Category')).toBe('dimension');
  });
});

describe('columns of a table', () => {
  const orders: SyntheticSchema = {
    tables: [
      {
        name: 'Orders',
        columns: [
          'Quantity',
          'Order Id',
          'Customer Key',
          'Discount',
          ['Order Date', 'DateTime'],
          'Notes',
          'Customer Name',
          'Region',
          'RowNumber-2662979B-1795-4F74-8F37-6A1BA8059B61',
          'Freight',
        ],
      },
      { name: 'Customer', columns: ['Customer Key', 'Customer Name'] },
    ],
    relationships: [{ many: ['Orders', 'Customer Key'], one: ['Customer', 'Customer Key'] }],
  };
  const columnsOf = (limit: number) =>
    buildOutline(schemaOf(orders), { ...MAX_LIMITS, columns: limit }).tables.find((table) => table.name === 'Orders');

  it('hides the RowNumber column and does not count it', () => {
    const table = columnsOf(14);
    expect(table?.columnCount).toBe(9);
    expect(table?.columns.map((column) => column.name)).not.toContain('RowNumber-2662979B-1795-4F74-8F37-6A1BA8059B61');
  });

  it('lists join keys, other keys and dates first, then names and kinds, then the plain columns', () => {
    expect(columnsOf(14)?.columns.map((column) => column.name)).toEqual([
      'Customer Key',
      'Order Id',
      'Order Date',
      'Customer Name',
      'Region',
      'Quantity',
      'Discount',
      'Notes',
      'Freight',
    ]);
  });

  it('keeps the column types', () => {
    expect(columnsOf(5)?.columns).toEqual([
      { name: 'Customer Key', type: 'Text' },
      { name: 'Order Id', type: 'Text' },
      { name: 'Order Date', type: 'DateTime' },
      { name: 'Customer Name', type: 'Text' },
      { name: 'Region', type: 'Text' },
    ]);
  });

  it('never gives keys and dates more than half the slots, so names stay', () => {
    expect(columnsOf(4)?.columns.map((column) => column.name)).toEqual(['Customer Key', 'Order Id', 'Customer Name', 'Region']);
    expect(columnsOf(5)?.columns.map((column) => column.name)).toEqual(['Customer Key', 'Order Id', 'Order Date', 'Customer Name', 'Region']);
    expect(columnsOf(1)?.columns.map((column) => column.name)).toEqual(['Customer Key']);
    expect(columnsOf(0)?.columns).toEqual([]);
  });

  it('uses the slots left over for more keys when there is nothing else to show', () => {
    const keys = buildOutline(
      schemaOf({ tables: [{ name: 'Keys', columns: Array.from({ length: 10 }, (_, index) => `Key ${index} Id`) }] }),
      { ...MAX_LIMITS, columns: 6 }
    );
    expect(keys.tables[0].columns.map((column) => column.name)).toEqual(Array.from({ length: 6 }, (_, index) => `Key ${index} Id`));
  });

  it('recognizes keys by their names', () => {
    const names = ['ProductKey', 'CustomerID', 'Item Id', 'order_id', 'Zip Code', 'Paid', 'Valid', 'Hidden', 'Total'];
    const outline = buildOutline(schemaOf({ tables: [{ name: 'T', columns: names }] }), { ...MAX_LIMITS, columns: 4 });
    // Four slots: two for keys (the first two keys), two for the others. Paid, Valid and Hidden are not keys.
    expect(outline.tables[0].columns.map((column) => column.name)).toEqual(['ProductKey', 'CustomerID', 'Paid', 'Valid']);
  });
});

describe('measures and relationships', () => {
  it('takes measures from the tables with the most of them first and drops long format strings', () => {
    const schema = schemaOf({
      tables: [
        { name: 'Small', measures: [['S1', '0'], 'S2', 'S3'] },
        { name: 'Big', measures: [['B1', '#,0.00'], ['B2', 'x'.repeat(41)], 'B3', 'B4', 'B5'] },
      ],
    });
    const outline = buildOutline(schema, { ...MAX_LIMITS, measures: 6 });
    expect(outline.measures).toEqual([
      { name: 'B1', table: 'Big', format: '#,0.00' },
      { name: 'B2', table: 'Big', format: null },
      { name: 'B3', table: 'Big', format: null },
      { name: 'B4', table: 'Big', format: null },
      { name: 'B5', table: 'Big', format: null },
      { name: 'S1', table: 'Small', format: '0' },
    ]);
    expect(buildOutline(schema, { ...MAX_LIMITS, formats: false }).measures.every((measure) => measure.format === null)).toBe(true);
  });

  it('marks a relationship that filters both ways, leaves the cardinality out and lists each relationship once', () => {
    const schema = schemaOf({
      tables: [
        { name: 'Sales', columns: ['Product Key'] },
        { name: 'Product', columns: ['Product Key'] },
      ],
      relationships: [
        { many: ['Sales', 'Product Key'], one: ['Product', 'Product Key'], both: true },
        { many: ['Sales', 'Product Key'], one: ['Product', 'Product Key'], both: true },
      ],
    });
    expect(buildOutline(schema, MAX_LIMITS).relationships).toEqual(['Sales[Product Key] -> Product[Product Key] (filters both ways)']);
  });

  it('cuts a relationship line to the 200 characters the contract allows', () => {
    const long = 'T'.repeat(110);
    const schema = schemaOf({
      tables: [
        { name: long + '1', columns: ['K'.repeat(100)] },
        { name: long + '2', columns: ['K'.repeat(100)] },
      ],
      relationships: [{ many: [long + '1', 'K'.repeat(100)], one: [long + '2', 'K'.repeat(100)] }],
    });
    const lines = buildOutline(schema, MAX_LIMITS).relationships;
    expect(lines[0]).toHaveLength(200);
    expect(lines[0].endsWith('…')).toBe(true);
    expect(ModelOutlineSchema.safeParse(buildOutline(schema, MAX_LIMITS)).success).toBe(true);
  });

  it('lists the relationships between the tables that are shown before the others', () => {
    const outline = buildOutline(schemaOf(wideModel(40, 3, 5)), { ...MAX_LIMITS, tables: 5, relationships: 5 });
    // The table of measures, the calendar (related to every fact) and three facts are shown.
    expect(outline.tables.map((table) => table.name)).toEqual(['Measures', 'Calendar', 'Fact 1', 'Fact 2', 'Fact 3']);
    expect(outline.relationships).toEqual([
      'Fact 1[Date Key] -> Calendar[Date Key]',
      'Fact 2[Date Key] -> Calendar[Date Key]',
      'Fact 3[Date Key] -> Calendar[Date Key]',
      'Fact 4[Date Key] -> Calendar[Date Key]',
      'Fact 5[Date Key] -> Calendar[Date Key]',
    ]);
  });

  it('puts the one storage mode of the model on every table, the mode of each table, or null', () => {
    const schema = schemaOf(wideModel(2, 2, 2));
    expect(buildOutline(schema, MAX_LIMITS, 'Import').tables.every((table) => table.storageMode === 'Import')).toBe(true);
    expect(buildOutline(schema, MAX_LIMITS).tables.every((table) => table.storageMode === null)).toBe(true);
    // Per table: by lower-cased name, and null for a table the map does not list.
    const modes = new Map([
      ['fact 1', 'DirectQuery'],
      ['calendar', 'Import'],
    ]);
    expect(buildOutline(schema, MAX_LIMITS, modes).tables.map((table) => [table.name, table.storageMode])).toEqual([
      ['Measures', null],
      ['Calendar', 'Import'],
      ['Fact 1', 'DirectQuery'],
      ['Fact 2', null],
    ]);
  });
});

describe('truncated', () => {
  it('is false when everything fits and true as soon as a table, a measure or a relationship is left out', () => {
    const small = schemaOf(FIXTURES.schemaSmallModel);
    expect(buildOutline(small, MAX_LIMITS).truncated).toBe(false);
    expect(buildOutline(small, { ...MAX_LIMITS, tables: 5 }).truncated).toBe(true);
    expect(buildOutline(small, { ...MAX_LIMITS, measures: 15 }).truncated).toBe(true);
    expect(buildOutline(small, { ...MAX_LIMITS, relationships: 1 }).truncated).toBe(true);
  });

  it('does not count a column list that was shortened: columnCount says how many there are', () => {
    const wide = schemaOf({ tables: [{ name: 'Wide', columns: Array.from({ length: 30 }, (_, index) => `Column ${index}`) }] });
    const outline = buildOutline(wide, MAX_LIMITS);
    expect(outline.truncated).toBe(false);
    expect(outline.tables[0].columns).toHaveLength(14);
    expect(outline.tables[0].columnCount).toBe(30);
  });
});

describe('counts', () => {
  it('counts the visible columns, the measures and the large fact tables of the real capture', () => {
    expect(countVisibleColumns(metrics)).toBe(736);
    expect(countMeasures(metrics)).toBe(271);
    expect(countLargeFacts(metrics)).toBe(34);
  });

  it('leaves the hidden RowNumber columns out of the column count', () => {
    const schema = schemaOf({ tables: [{ name: 'T', columns: ['A', 'B', 'RowNumber-2662979B-1795-4F74-8F37-6A1BA8059B61'] }] });
    expect(countVisibleColumns(schema)).toBe(2);
  });

  it('counts only fact tables with many columns as large facts', () => {
    const schema = schemaOf({
      tables: [
        { name: 'Wide fact', columns: Array.from({ length: 8 }, (_, index) => `C${index}`) },
        { name: 'Narrow fact', columns: ['A', 'B'] },
        { name: 'Wide dimension', columns: Array.from({ length: 12 }, (_, index) => `C${index}`) },
        { name: 'Key', columns: ['K'] },
      ],
      relationships: [
        { many: ['Wide fact', 'C0'], one: ['Key', 'K'] },
        { many: ['Narrow fact', 'A'], one: ['Key', 'K'] },
        { many: ['Narrow fact', 'B'], one: ['Wide dimension', 'C1'] },
        { many: ['Wide fact', 'C1'], one: ['Wide dimension', 'C1'] },
        { many: ['Wide fact', 'C2'], one: ['Wide dimension', 'C2'] },
      ],
    });
    const kinds = kindsOf(schema);
    expect(kinds.get('Wide fact')).toBe('fact');
    expect(kinds.get('Wide dimension')).toBe('dimension');
    expect(countLargeFacts(schema)).toBe(1);
    expect(largeFactTables(schema)).toEqual(['Wide fact']);
  });

  it('names the large fact tables, the most connected first and the schema order within a tie, as many as are counted', () => {
    const wide = (name: string) => ({ name, columns: Array.from({ length: 9 }, (_, index) => `C${index}`) });
    const schema = schemaOf({
      tables: [wide('Small'), { name: 'Dim A', columns: ['K'] }, { name: 'Dim B', columns: ['K'] }, wide('Big'), wide('Also small')],
      relationships: [
        { many: ['Small', 'C0'], one: ['Dim A', 'K'] },
        { many: ['Big', 'C0'], one: ['Dim A', 'K'] },
        { many: ['Big', 'C1'], one: ['Dim B', 'K'] },
        { many: ['Also small', 'C0'], one: ['Dim A', 'K'] },
      ],
    });
    expect(largeFactTables(schema)).toEqual(['Big', 'Small', 'Also small']);
    expect(countLargeFacts(schema)).toBe(3);
  });

  it('names the 34 large fact tables of the real capture, with the best connected first, and the one of the demo model', () => {
    const names = largeFactTables(metrics);
    expect(names).toHaveLength(34);
    expect(new Set(names).size).toBe(34);
    expect(names).toEqual(largeFactTables(metrics));
    const demo = schemaOf(FIXTURES.demoSchema);
    expect(largeFactTables(demo)).toEqual(['Sales']);
  });

  it('names no table when the model has no relationships, and not the hidden RowNumber column as a column', () => {
    expect(largeFactTables(schemaOf({ tables: [{ name: 'Lone', columns: Array.from({ length: 12 }, (_, index) => `C${index}`) }] }))).toEqual([]);
    const columns = ['K', ...Array.from({ length: 6 }, (_, index) => `C${index}`), 'RowNumber-2662979B-1795-4F74-8F37-6A1BA8059B61'];
    const schema = schemaOf({
      tables: [{ name: 'Seven', columns }, { name: 'Key', columns: ['K'] }],
      relationships: [{ many: ['Seven', 'K'], one: ['Key', 'K'] }],
    });
    expect(largeFactTables(schema)).toEqual([]);
  });
});

describe('fitOutline', () => {
  const sizeOf = (outline: unknown) => JSON.stringify(outline).length;

  it('goes from everything the contract allows down to a few names', () => {
    expect(FIT_LEVELS[0]).toEqual(MAX_LIMITS);
    for (let index = 1; index < FIT_LEVELS.length; index++) {
      const [larger, smaller] = [FIT_LEVELS[index - 1], FIT_LEVELS[index]];
      expect(smaller.tables).toBeLessThanOrEqual(larger.tables);
      expect(smaller.columns).toBeLessThanOrEqual(larger.columns);
      expect(smaller.measures).toBeLessThanOrEqual(larger.measures);
      expect(smaller.relationships).toBeLessThanOrEqual(larger.relationships);
    }
  });

  it('gives a valid outline at every level, for a big model and for a small one', () => {
    for (const schema of [metrics, schemaOf(FIXTURES.schemaSmallModel), schemaOf(wideModel(60, 30, 100))]) {
      for (const level of FIT_LEVELS) {
        const outline = buildOutline(schema, level);
        expect(ModelOutlineSchema.safeParse(outline).success).toBe(true);
        expect(outline.tables.length).toBeLessThanOrEqual(level.tables);
      }
    }
  });

  it('returns the largest level that fits', () => {
    for (const budget of [4_000, 3_000, 2_000, 1_000]) {
      const fitted = fitOutline(metrics, null, (outline) => sizeOf(outline) <= budget);
      expect(sizeOf(fitted)).toBeLessThanOrEqual(budget);
      const index = FIT_LEVELS.findIndex((level) => sizeOf(buildOutline(metrics, level)) <= budget);
      expect(fitted).toEqual(buildOutline(metrics, FIT_LEVELS[index]));
      if (index > 0) expect(sizeOf(buildOutline(metrics, FIT_LEVELS[index - 1]))).toBeGreaterThan(budget);
    }
  });

  it('returns the full outline when it fits and the smallest level when nothing does', () => {
    expect(fitOutline(metrics, null, () => true)).toEqual(buildOutline(metrics, MAX_LIMITS));
    const smallest = fitOutline(metrics, null, () => false);
    expect(smallest).toEqual(buildOutline(metrics, FIT_LEVELS[FIT_LEVELS.length - 1]));
    expect(smallest.tables).toHaveLength(3);
    expect(smallest.tables.every((table) => table.columns.length === 0)).toBe(true);
  });

  it('keeps the table of measures and the hub dimensions however tight the budget', () => {
    const fitted = fitOutline(metrics, null, (outline) => sizeOf(outline) <= 1_500);
    expect(fitted.tables.map((table) => table.name).slice(0, 2)).toEqual(['All Measures', 'Items']);
  });

  it('hides the RowNumber columns at every level', () => {
    const schema = schemaOf({
      tables: [{ name: 'T', columns: ['RowNumber-2662979B-1795-4F74-8F37-6A1BA8059B61', 'A', 'B'] }],
    });
    for (const level of FIT_LEVELS) {
      for (const table of buildOutline(schema, level).tables) {
        expect(table.columns.map((column) => column.name).join()).not.toMatch(/RowNumber/);
      }
    }
  });
});
