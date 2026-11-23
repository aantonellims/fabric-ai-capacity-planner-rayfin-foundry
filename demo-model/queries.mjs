// DAX used to verify the demo model and to read its metadata the way the advisor does.
// METADATA_QUERIES are the same three queries as agent/scripts/capture-fixtures.mjs.
export const METADATA_QUERIES = [
  'EVALUATE ROW("tables", COUNTROWS(INFO.VIEW.TABLES()), "import", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Import")), 0), "directQuery", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "DirectQuery")), 0), "dual", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Dual")), 0), "directLake", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Direct Lake")), 0), "calcTables", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT ISBLANK([Expression]) && ISBLANK([CalculationGroupPrecedence]))), 0), "calcGroups", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT ISBLANK([CalculationGroupPrecedence]))), 0))',
  'EVALUATE ROW("relationships", COUNTROWS(INFO.VIEW.RELATIONSHIPS()), "manyToMany", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), [FromCardinality] = "Many" && [ToCardinality] = "Many")), 0), "bidirectional", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), [CrossFilteringBehavior] = "BothDirections")), 0), "inactive", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), NOT [IsActive])), 0))',
  'EVALUATE ROW("columns", COUNTROWS(INFO.VIEW.COLUMNS()), "calculatedColumns", COALESCE(COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [Type] = "Calculated")), 0), "measures", COUNTROWS(INFO.VIEW.MEASURES()), "measuresWithExpression", COALESCE(COUNTROWS(FILTER(INFO.VIEW.MEASURES(), NOT ISBLANK([Expression]))), 0))',
];

export const CHECKS = [
  {
    name: 'row counts per table',
    query:
      'EVALUATE ROW("Sales", COUNTROWS(Sales), "Date", COUNTROWS(\'Date\'), "Product", COUNTROWS(Product), "Customer", COUNTROWS(Customer), "Store", COUNTROWS(Store), "Promotion", COUNTROWS(Promotion), "PromotionProduct", COUNTROWS(PromotionProduct))',
  },
  {
    name: 'data shape',
    query:
      'EVALUATE ROW("Orders", [Orders], "Customers", [Customers], "ProductsSold", DISTINCTCOUNT(Sales[ProductKey]), "ProductNames", DISTINCTCOUNT(Product[Product Name]), "StoresUsed", DISTINCTCOUNT(Sales[StoreKey]), "FirstOrder", MIN(Sales[OrderDate]), "LastOrder", MAX(Sales[OrderDate]))',
  },
  {
    name: 'measures in the total context',
    query:
      'EVALUATE ROW("Sales Amount", [Sales Amount], "Quantity", [Quantity], "Cost Amount", [Cost Amount], "Margin", [Margin], "Margin %", [Margin %], "Orders", [Orders], "Customers", [Customers], "Average Order Value", [Average Order Value], "Sales Share of Category", [Sales Share of Category], "Top 10 Product Sales", [Top 10 Product Sales], "Discount Impact", [Discount Impact])',
  },
  {
    name: 'time-intelligence measures in June 2025',
    query:
      'EVALUATE CALCULATETABLE(ROW("Sales Amount", [Sales Amount], "Sales LY", [Sales LY], "Sales YoY %", [Sales YoY %], "Sales MTD", [Sales MTD], "Sales YTD", [Sales YTD], "Sales Rolling 3M", [Sales Rolling 3M]), \'Date\'[Year Month Number] = 202506)',
  },
  {
    name: 'year over year by year',
    query:
      'EVALUATE SUMMARIZECOLUMNS(\'Date\'[Year], "Sales", [Sales Amount], "Sales LY", [Sales LY], "YoY %", [Sales YoY %]) ORDER BY \'Date\'[Year]',
  },
  {
    name: 'top 10 products by sales',
    query:
      'EVALUATE TOPN(10, SUMMARIZECOLUMNS(\'Product\'[Product Name], "Sales", [Sales Amount]), [Sales], DESC) ORDER BY [Sales] DESC',
  },
  {
    name: 'distinct counts by category',
    query:
      'EVALUATE SUMMARIZECOLUMNS(\'Product\'[Category], "Orders", [Orders], "Customers", [Customers]) ORDER BY \'Product\'[Category]',
  },
  {
    name: 'share of category by subcategory (top 5)',
    query:
      'EVALUATE TOPN(5, SUMMARIZECOLUMNS(\'Product\'[Category], \'Product\'[Subcategory], "Share", [Sales Share of Category]), [Share], DESC) ORDER BY [Share] DESC',
  },
  {
    name: 'sales by promotion through the many-to-many relationship (top 5)',
    query:
      'EVALUATE TOPN(5, SUMMARIZECOLUMNS(Promotion[Promotion Name], "Sales", [Sales Amount]), [Sales], DESC) ORDER BY [Sales] DESC',
  },
];
