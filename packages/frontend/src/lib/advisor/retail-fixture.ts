import { indexCatalog, type ModelCatalog } from './model-catalog';

/** A retail model for tests: two facts (Sales, Inventory), four dimensions, measures on the facts. */
export const RETAIL: ModelCatalog = {
  modelName: 'Retail',
  complete: true,
  tables: [
    {
      name: 'Sales',
      kind: 'fact',
      columnsComplete: true,
      connections: 4,
      measureTable: false,
      columns: [
        { name: 'SalesKey', type: 'Int64' },
        { name: 'OrderDate', type: 'DateTime' },
        { name: 'ProductKey', type: 'Int64' },
        { name: 'CustomerKey', type: 'Int64' },
        { name: 'StoreKey', type: 'Int64' },
        { name: 'Quantity', type: 'Int64' },
        { name: 'UnitPrice', type: 'Decimal' },
        { name: 'Amount', type: 'Decimal' },
      ],
      measures: ['Total Sales', 'Total Cost', 'Margin %', 'Order Count'],
    },
    {
      name: 'Inventory',
      kind: 'fact',
      columnsComplete: true,
      connections: 2,
      measureTable: false,
      columns: [
        { name: 'ProductKey', type: 'Int64' },
        { name: 'StoreKey', type: 'Int64' },
        { name: 'OnHand', type: 'Int64' },
        { name: 'SnapshotDate', type: 'DateTime' },
      ],
      measures: ['Stock on Hand'],
    },
    {
      name: 'Product',
      kind: 'dimension',
      columnsComplete: true,
      connections: 2,
      measureTable: false,
      columns: [
        { name: 'ProductKey', type: 'Int64' },
        { name: 'Category', type: 'String' },
        { name: 'Brand', type: 'String' },
        { name: 'Name', type: 'String' },
      ],
      measures: [],
    },
    {
      name: 'Customer',
      kind: 'dimension',
      columnsComplete: true,
      connections: 1,
      measureTable: false,
      columns: [
        { name: 'CustomerKey', type: 'Int64' },
        { name: 'Name', type: 'String' },
        { name: 'Country', type: 'String' },
        { name: 'Segment', type: 'String' },
      ],
      measures: [],
    },
    {
      name: 'Store',
      kind: 'dimension',
      columnsComplete: true,
      connections: 2,
      measureTable: false,
      columns: [
        { name: 'StoreKey', type: 'Int64' },
        { name: 'Region', type: 'String' },
        { name: 'StoreName', type: 'String' },
      ],
      measures: [],
    },
    {
      name: 'Date',
      kind: 'dimension',
      columnsComplete: true,
      connections: 1,
      measureTable: false,
      columns: [
        { name: 'Date', type: 'DateTime' },
        { name: 'Year', type: 'Int64' },
        { name: 'Month', type: 'String' },
      ],
      measures: [],
    },
  ],
};

export const RETAIL_INDEX = indexCatalog(RETAIL);

/** Twelve queries that spread over the retail model: both facts, every dimension, several measures, every kind of question and calculation. */
export const RETAIL_SPREAD: { id: string; tier: 'aggregate' | 'slice' | 'time-intelligence' | 'ratio' | 'distinct-or-many-to-many' | 'multi-dimension'; dax: string }[] = [
  { id: 'total', tier: 'aggregate', dax: `EVALUATE ROW("t", [Total Sales])` },
  { id: 'category', tier: 'slice', dax: `EVALUATE SUMMARIZECOLUMNS('Product'[Category], "s", [Total Sales], "m", [Margin %]) ORDER BY [s] DESC` },
  { id: 'country-region', tier: 'slice', dax: `EVALUATE SUMMARIZECOLUMNS('Customer'[Country], 'Store'[Region], "c", [Total Cost]) ORDER BY [c] DESC` },
  { id: 'top-customers', tier: 'slice', dax: `EVALUATE TOPN(5, SUMMARIZECOLUMNS('Customer'[Name], "o", [Order Count]), [o], DESC)` },
  { id: 'by-year', tier: 'slice', dax: `EVALUATE SUMMARIZECOLUMNS('Date'[Year], "s", [Total Sales]) ORDER BY 'Date'[Year]` },
  { id: 'ytd', tier: 'time-intelligence', dax: `EVALUATE ROW("ytd", CALCULATE([Total Sales], DATESYTD('Date'[Date])))` },
  { id: 'share', tier: 'ratio', dax: `EVALUATE SUMMARIZECOLUMNS('Product'[Brand], "share", DIVIDE([Total Sales], CALCULATE([Total Sales], ALL('Product')))) ORDER BY [share] DESC` },
  { id: 'avg-count', tier: 'slice', dax: `EVALUATE SUMMARIZECOLUMNS('Store'[StoreName], "a", AVERAGE(Sales[UnitPrice]), "c", COUNTROWS(Sales)) ORDER BY [c] DESC` },
  { id: 'distinct-max', tier: 'distinct-or-many-to-many', dax: `EVALUATE ROW("d", DISTINCTCOUNT(Sales[CustomerKey]), "mx", MAX(Sales[Amount]), "on", SUM(Inventory[OnHand]))` },
  { id: 'filtered', tier: 'slice', dax: `EVALUATE ROW("filtered", CALCULATE([Stock on Hand], 'Store'[Region] = "West"))` },
  {
    id: 'deep',
    tier: 'multi-dimension',
    dax: `EVALUATE TOPN(20, SUMMARIZECOLUMNS('Product'[Category], 'Store'[Region], 'Date'[Year], "s", [Total Sales], "py", CALCULATE([Total Sales], SAMEPERIODLASTYEAR('Date'[Date]))), [s], DESC)`,
  },
  { id: 'brand-month', tier: 'slice', dax: `EVALUATE SUMMARIZECOLUMNS('Product'[Brand], 'Date'[Month], "s", [Total Sales]) ORDER BY [s] DESC` },
];
