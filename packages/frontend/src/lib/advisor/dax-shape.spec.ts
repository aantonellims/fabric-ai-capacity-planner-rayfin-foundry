import { describe, expect, it } from 'vitest';

import { shapeOf } from './dax-shape';
import { catalogFromOutline, indexCatalog } from './model-catalog';
import { coverageOf } from './probe-coverage';
import { RETAIL_INDEX } from './retail-fixture';

describe('shapeOf', () => {
  it('reads a single figure as a simple total on the fact its measure lives in', () => {
    const shape = shapeOf(`EVALUATE ROW("Total", [Total Sales])`, RETAIL_INDEX);
    expect(shape.shapes).toEqual(['total']);
    expect(shape.calcs).toEqual(['measure']);
    expect(shape.measures).toEqual(['Total Sales']);
    expect(shape.facts).toEqual(['Sales']);
    expect(shape.complexity).toBe('simple');
    expect(shape.unknown).toEqual([]);
  });

  it('reads a measure by one attribute as a simple slice, and an alias in ORDER BY is not a measure', () => {
    const shape = shapeOf(`EVALUATE SUMMARIZECOLUMNS('Product'[Category], "Sales", [Total Sales]) ORDER BY [Sales] DESC`, RETAIL_INDEX);
    expect(shape.shapes).toEqual(['slice']);
    expect(shape.groupers).toEqual(['Product[Category]']);
    expect(shape.dimensions).toEqual(['Product']);
    expect(shape.complexity).toBe('simple');
    expect(shape.unknown).toEqual([]);
  });

  it('counts a measure whose name the query also gives to the column it fills ("Total Sales", [Total Sales])', () => {
    const total = shapeOf(`EVALUATE ROW("Total Sales", [Total Sales], "Order Count", [Order Count])`, RETAIL_INDEX);
    expect(total.measures).toEqual(['Total Sales', 'Order Count']);
    expect(total.calcs).toEqual(['measure']);
    const sorted = shapeOf(`EVALUATE SUMMARIZECOLUMNS('Product'[Category], "Total Sales", [Total Sales]) ORDER BY [Total Sales] DESC`, RETAIL_INDEX);
    expect(sorted.measures).toEqual(['Total Sales']);
    const inside = shapeOf(`EVALUATE SUMMARIZECOLUMNS('Product'[Category], "Total Sales", CALCULATE([Total Sales], 'Store'[Region] = "West"))`, RETAIL_INDEX);
    expect(inside.measures).toEqual(['Total Sales']);
  });

  it('does not count a measure when its name only names a column that something else fills', () => {
    const shape = shapeOf(`EVALUATE SUMMARIZECOLUMNS('Product'[Category], "Total Sales", SUM('Sales'[Amount])) ORDER BY [Total Sales] DESC`, RETAIL_INDEX);
    expect(shape.measures).toEqual([]);
    expect(shape.calcs).toEqual(['sum']);
  });

  it('reads TOPN as a ranking and a medium query', () => {
    const shape = shapeOf(`EVALUATE TOPN(10, SUMMARIZECOLUMNS('Customer'[Name], "S", [Total Sales]), [S], DESC)`, RETAIL_INDEX);
    expect(shape.shapes).toEqual(['slice', 'ranking']);
    expect(shape.complexity).toBe('medium');
    expect(shape.why.join(' ')).toMatch(/ranking \(topn\)/);
  });

  it('reads a year-over-year growth by three attributes as a complex trend, time comparison and ratio', () => {
    const shape = shapeOf(
      `EVALUATE SUMMARIZECOLUMNS('Product'[Category], 'Store'[Region], 'Date'[Year],
         "Sales", [Total Sales],
         "PY", CALCULATE([Total Sales], SAMEPERIODLASTYEAR('Date'[Date])),
         "Growth", DIVIDE([Total Sales], CALCULATE([Total Sales], SAMEPERIODLASTYEAR('Date'[Date]))) - 1)
       ORDER BY 'Date'[Year]`,
      RETAIL_INDEX
    );
    expect(shape.shapes).toEqual(['slice', 'cross-slice', 'trend', 'time-comparison', 'ratio']);
    expect(shape.complexity).toBe('complex');
    expect(shape.tables.sort()).toEqual(['Date', 'Product', 'Store']);
    expect(shape.unknown).toEqual([]);
  });

  it('names what the model does not have', () => {
    const shape = shapeOf(`EVALUATE SUMMARIZECOLUMNS('Products'[Category], "x", [Revenue], "y", 'Sales'[Profit])`, RETAIL_INDEX);
    expect(shape.unknown).toEqual(expect.arrayContaining([expect.stringContaining('no table "Products"'), expect.stringContaining('no measure or column "Revenue"'), expect.stringContaining('"Sales" has no column or measure "Profit"')]));
  });

  it('says what the model really has where a name was looked for, so it can be corrected and not guessed again', () => {
    const shape = shapeOf(`EVALUATE SUMMARIZECOLUMNS('Products'[Category], "x", [Revenue], "y", 'Sales'[Profit], "z", 'Sales'[Category])`, RETAIL_INDEX);
    const tables = RETAIL_INDEX.catalog.tables.map((t) => t.name).join(', ');
    const sales = RETAIL_INDEX.table('Sales');
    expect(shape.hints).toEqual(
      expect.arrayContaining([
        `tables: ${tables}`,
        `columns of "Sales": ${sales?.columns.map((c) => c.name).join(', ')}`,
        'a column "Category" is in: Product',
        `measures of the model: ${RETAIL_INDEX.measureNames.join(', ')}`,
      ])
    );
    expect(shapeOf(`EVALUATE ROW("x", [Total Sales])`, RETAIL_INDEX).hints).toEqual([]);
  });

  it('cuts a long list of names, and says when the model has no measure to suggest', () => {
    const wide = indexCatalog({
      modelName: 'Wide',
      complete: true,
      tables: [
        {
          name: 'Facts',
          kind: 'fact',
          columns: Array.from({ length: 60 }, (_, i) => ({ name: `Col${i}`, type: 'Text' })),
          columnsComplete: true,
          measures: [],
          connections: 1,
          measureTable: false,
        },
      ],
    });
    const hints = shapeOf(`EVALUATE ROW("x", SUM(Facts[Nope]), "y", [Gone])`, wide).hints;
    expect(hints).toContain(`columns of "Facts": ${Array.from({ length: 40 }, (_, i) => `Col${i}`).join(', ')} and 20 more`);
    expect(hints).toContain("the model has no measures: write the calculation over a column, such as SUM('Table'[Column])");
  });

  it('accepts a measure written with its table, a column of a table, and any letter case', () => {
    const shape = shapeOf(`EVALUATE SUMMARIZECOLUMNS('product'[CATEGORY], "x", 'Sales'[total sales])`, RETAIL_INDEX);
    expect(shape.unknown).toEqual([]);
    expect(shape.measures).toEqual(['Total Sales']);
  });

  it('knows the calculation of each aggregate and counts distinct members apart from rows', () => {
    const shape = shapeOf(
      `EVALUATE ROW("a", AVERAGE(Sales[UnitPrice]), "n", COUNTROWS(Sales), "d", COUNTROWS(DISTINCT('Customer'[CustomerKey])), "m", MAX(Sales[Amount]), "s", SUM(Sales[Quantity]))`,
      RETAIL_INDEX
    );
    expect(shape.calcs).toEqual(['sum', 'average', 'count', 'distinct-count', 'extreme']);
    expect(shape.unknown).toEqual([]);
  });

  it('sees a filter on a value however it is written', () => {
    expect(shapeOf(`EVALUATE ROW("x", CALCULATE([Total Sales], 'Product'[Category] = "Bikes"))`, RETAIL_INDEX).shapes).toContain('filtered');
    expect(shapeOf(`EVALUATE SUMMARIZECOLUMNS('Store'[Region], TREATAS({"West"}, 'Store'[Region]), "x", [Total Sales])`, RETAIL_INDEX).shapes).toContain('filtered');
    expect(shapeOf(`EVALUATE SUMMARIZECOLUMNS('Store'[Region], "x", [Total Sales])`, RETAIL_INDEX).shapes).not.toContain('filtered');
  });

  it('does not take a measure the query defines, or a variable, for an unknown name', () => {
    const shape = shapeOf(
      `DEFINE MEASURE 'Sales'[Margin2] = [Total Sales] - [Total Cost]
       VAR best = 1
       EVALUATE ROW("m", [Margin2], "b", best)`,
      RETAIL_INDEX
    );
    expect(shape.unknown).toEqual([]);
  });

  it('does not report names it cannot check when the model lists only part of its columns', () => {
    const outline = catalogFromOutline({
      modelName: 'Big',
      workspaceName: null,
      tables: [{ name: 'Sales', kind: 'fact', storageMode: null, columnCount: 40, columns: [{ name: 'Amount', type: 'Decimal' }], measureCount: 0 }],
      measures: [],
      relationships: [],
      hasCustomInstructions: null,
      verifiedAnswers: null,
      truncated: false,
    });
    const shape = shapeOf(`EVALUATE ROW("x", SUM(Sales[Discount]))`, indexCatalog(outline));
    expect(shape.unknown).toEqual([]);
    expect(shape.unverified).toBe(1);
  });

  it('takes the names as written when there is no model to check them against', () => {
    const shape = shapeOf(`EVALUATE SUMMARIZECOLUMNS('Whatever'[Col], "x", [Anything])`);
    expect(shape.unknown).toEqual([]);
    expect(shape.tables).toEqual(['Whatever']);
    expect(shape.measures).toEqual(['Anything']);
  });
});

describe('coverageOf', () => {
  const plan = (queries: string[]) => queries.map((dax, index) => ({ id: `q${index}`, shape: shapeOf(dax, RETAIL_INDEX) }));

  const NARROW = plan([
    `EVALUATE ROW("t", [Total Sales])`,
    `EVALUATE SUMMARIZECOLUMNS('Product'[Category], "s", [Total Sales])`,
    `EVALUATE SUMMARIZECOLUMNS('Product'[Brand], "s", [Total Sales])`,
    `EVALUATE SUMMARIZECOLUMNS('Product'[Name], "s", [Total Sales])`,
  ]);

  it('asks for what a narrow plan leaves out, most important first', () => {
    const coverage = coverageOf(NARROW, RETAIL_INDEX, 12, null);
    expect(coverage.checked).toBe(true);
    expect(coverage.gaps.join(' ')).toMatch(/Inventory/);
    expect(coverage.gaps.join(' ')).toMatch(/dimension/);
    expect(coverage.gaps.join(' ')).toMatch(/kinds of question/);
    expect(coverage.score).toBeLessThan(60);
  });

  it('is satisfied by a plan that spreads over the facts, dimensions, measures, questions and calculations', () => {
    const spread = plan([
      `EVALUATE ROW("t", [Total Sales])`,
      `EVALUATE SUMMARIZECOLUMNS('Product'[Category], "s", [Total Sales], "m", [Margin %])`,
      `EVALUATE SUMMARIZECOLUMNS('Customer'[Country], 'Store'[Region], "s", [Total Cost])`,
      `EVALUATE TOPN(5, SUMMARIZECOLUMNS('Customer'[Name], "s", [Order Count]), [s], DESC)`,
      `EVALUATE SUMMARIZECOLUMNS('Date'[Year], "s", [Total Sales]) ORDER BY 'Date'[Year]`,
      `EVALUATE ROW("ytd", CALCULATE([Total Sales], DATESYTD('Date'[Date])))`,
      `EVALUATE SUMMARIZECOLUMNS('Product'[Brand], "share", DIVIDE([Total Sales], CALCULATE([Total Sales], ALL('Product'))))`,
      `EVALUATE SUMMARIZECOLUMNS('Store'[StoreName], "a", AVERAGE(Sales[UnitPrice]), "c", COUNTROWS(Sales))`,
      `EVALUATE ROW("d", DISTINCTCOUNT(Sales[CustomerKey]), "mx", MAX(Sales[Amount]), "on", SUM(Inventory[OnHand]))`,
      `EVALUATE ROW("filtered", CALCULATE([Stock on Hand], 'Store'[Region] = "West"))`,
    ]);
    const coverage = coverageOf(spread, RETAIL_INDEX, 12, null);
    expect(coverage.gaps).toEqual([]);
    expect(coverage.facts.touched).toEqual(['Sales', 'Inventory']);
    expect(coverage.score).toBeGreaterThanOrEqual(90);
  });

  it('asks for a class the mix wants and the plan lacks, and for fewer queries of a class it has too many of', () => {
    const coverage = coverageOf(NARROW, RETAIL_INDEX, 12, { simple: 20, medium: 30, complex: 50 });
    expect(coverage.gaps[0]).toMatch(/No medium or complex query/);
    const crowded = coverageOf(NARROW, RETAIL_INDEX, 12, { simple: 10, medium: 0, complex: 90 });
    expect(crowded.gaps.join(' ')).toMatch(/simple queries are too many/);
  });

  it('names the dimensions used least when one crowds the plan and every other one is already used', () => {
    const crowded = plan([
      `EVALUATE SUMMARIZECOLUMNS('Product'[Category], "s", [Total Sales])`,
      `EVALUATE SUMMARIZECOLUMNS('Product'[Brand], "s", [Total Sales])`,
      `EVALUATE SUMMARIZECOLUMNS('Product'[Name], "s", [Total Sales])`,
      `EVALUATE SUMMARIZECOLUMNS('Product'[Category], 'Date'[Year], "s", [Total Sales])`,
      `EVALUATE SUMMARIZECOLUMNS('Product'[Brand], "s", [Total Cost])`,
      `EVALUATE SUMMARIZECOLUMNS('Customer'[Country], "s", [Total Sales])`,
      `EVALUATE SUMMARIZECOLUMNS('Store'[Region], "s", [Total Sales])`,
    ]);
    const coverage = coverageOf(crowded, RETAIL_INDEX, 12, null);
    expect(coverage.dimensions.used).toHaveLength(coverage.dimensions.total);
    expect(coverage.dimensions.crowded?.name).toBe('Product');
    const advice = coverage.gaps.find((gap) => gap.includes('lean less on it'));
    expect(advice).toMatch(/use other dimensions \("[^"]+"[^)]*\) in some/);
  });

  it('does not ask a small model for what it cannot hold', () => {
    const tiny = indexCatalog({
      modelName: 'Tiny',
      complete: true,
      tables: [
        { name: 'Items', kind: 'fact', columnsComplete: true, connections: 1, measureTable: false, columns: [{ name: 'Name', type: 'String' }, { name: 'Price', type: 'Decimal' }], measures: [] },
        { name: 'Kind', kind: 'dimension', columnsComplete: true, connections: 1, measureTable: false, columns: [{ name: 'Label', type: 'String' }], measures: [] },
      ],
    });
    const queries = [
      `EVALUATE ROW("n", COUNTROWS(Items))`,
      `EVALUATE SUMMARIZECOLUMNS('Kind'[Label], "p", SUM(Items[Price]))`,
      `EVALUATE TOPN(3, Items, Items[Price], DESC)`,
      `EVALUATE SUMMARIZECOLUMNS('Kind'[Label], Items[Name], TREATAS({"x"}, Items[Name]), "a", AVERAGE(Items[Price]), "d", DISTINCTCOUNT(Items[Name]), "x", MAX(Items[Price]))`,
    ];
    const coverage = coverageOf(
      queries.map((dax, i) => ({ id: `q${i}`, shape: shapeOf(dax, tiny) })),
      tiny,
      12,
      null
    );
    expect(coverage.gaps).toEqual([]);
  });

  it('says nothing was checked without the model', () => {
    const coverage = coverageOf(NARROW, null, 12, null);
    expect(coverage.checked).toBe(false);
    expect(coverage.gaps).toEqual([]);
  });
});
