/**
 * Measure logic as counts: how many measures use the patterns that make a query costly, counted inside the model
 * from the measure expressions, so that no expression text leaves it. One more metadata query, sent in the same
 * ExecuteQuery call as the three counting queries (the bridge takes up to four queries per call).
 *
 * The count is of measures, not of occurrences, and it reads the text of each expression after upper-casing it and
 * removing spaces, tabs, line breaks and no-break spaces, so that `SUMX (\n  Sales,` and `sumx(Sales,` read the same.
 * What it is, and what it is not:
 *  - distinctCounts: DISTINCTCOUNT( or DISTINCTCOUNTNOBLANK(.
 *  - nestedCalculate: two or more CALCULATE( calls in one measure. It cannot tell a call inside another from two
 *    side by side, so it counts both.
 *  - timeIntelligence: one of the time-intelligence functions of ITS_FUNCTIONS (DATESYTD, SAMEPERIODLASTYEAR, ...).
 *  - topNOrRank: TOPN(, RANKX( or RANK(.
 *  - dynamicSegmentation: an iterator over the distinct values of something (SUMX(VALUES(, COUNTX(DISTINCT(, ...)
 *    with an IF(, SWITCH( or FILTER( in the same measure: the shape of "classify each customer, then add up by
 *    class". Segmenting through a disconnected table alone (SELECTEDVALUE, TREATAS) is not caught.
 *  - iteratorsOverLargeTables: an iterator (an X-suffix function, FILTER, ADDCOLUMNS, SUMMARIZE, ...) whose FIRST
 *    argument is a large fact table written out by name, as in SUMX(Sales, ...) or FILTER('Sales', ...). A large
 *    table is one of the fact tables of the schema with many columns (the app has no row counts), at most
 *    MAX_LARGE_TABLES of them, the most connected first. It does not catch an iterator over a table that a variable
 *    or another measure returns, over VALUES(Sales[Key]), or over a table the schema does not rank among the large
 *    facts; a SUMX(Sales, ...) in a measure that another measure calls is counted once, for the measure it is in.
 * The expressions of measures that call other measures are not followed. Comments in an expression are read as code.
 *
 * It only means anything when the expressions can be read (a model the caller owns; otherwise [Expression] is blank):
 * `readableMeasures` says how many were, and the caller leaves the logic unknown when it is 0.
 */

/** Functions whose first argument is a table that they go through row by row. */
export const ITERATOR_FUNCTIONS = [
  'SUMX',
  'AVERAGEX',
  'COUNTX',
  'COUNTAX',
  'MAXX',
  'MINX',
  'MEDIANX',
  'RANKX',
  'PRODUCTX',
  'CONCATENATEX',
  'FILTER',
  'ADDCOLUMNS',
  'SELECTCOLUMNS',
  'SUMMARIZE',
  'GENERATE',
] as const;

/** Time-intelligence functions, written with the opening parenthesis. */
export const ITS_FUNCTIONS = [
  'DATESYTD(',
  'DATESQTD(',
  'DATESMTD(',
  'TOTALYTD(',
  'TOTALQTD(',
  'TOTALMTD(',
  'SAMEPERIODLASTYEAR(',
  'DATEADD(',
  'PARALLELPERIOD(',
  'DATESINPERIOD(',
  'DATESBETWEEN(',
  'PREVIOUSDAY(',
  'PREVIOUSMONTH(',
  'PREVIOUSQUARTER(',
  'PREVIOUSYEAR(',
  'NEXTDAY(',
  'NEXTMONTH(',
  'NEXTQUARTER(',
  'NEXTYEAR(',
  'OPENINGBALANCEMONTH(',
  'OPENINGBALANCEQUARTER(',
  'OPENINGBALANCEYEAR(',
  'CLOSINGBALANCEMONTH(',
  'CLOSINGBALANCEQUARTER(',
  'CLOSINGBALANCEYEAR(',
] as const;

/** An iterator over the distinct values of something, as it is written after the spaces are removed. */
export const MEMBER_ITERATORS = [
  'SUMX(VALUES(',
  'SUMX(DISTINCT(',
  'SUMX(ALL(',
  'SUMX(ALLSELECTED(',
  'SUMX(SUMMARIZE(',
  'SUMX(ADDCOLUMNS(',
  'COUNTX(VALUES(',
  'COUNTX(DISTINCT(',
  'COUNTX(ALL(',
  'AVERAGEX(VALUES(',
  'AVERAGEX(DISTINCT(',
  'AVERAGEX(ALL(',
  'MAXX(VALUES(',
  'MINX(VALUES(',
] as const;

/** At most this many large tables are named in the query. */
export const MAX_LARGE_TABLES = 12;

/** The bridge takes 4,000 characters per query: the tables that would not fit under this are left out. */
export const LOGIC_QUERY_MAX_CHARS = 3_900;

const dax = (text: string) => `"${text.replace(/"/g, '""')}"`;
const list = (items: readonly string[]) => `{${items.map(dax).join(', ')}}`;

/** A table name as it reads in a normalized expression: no white space, upper case, bare or quoted. */
function nameForms(name: string): string[] {
  const bare = name.replace(/\s+/g, '').toUpperCase();
  return bare === '' ? [] : [bare, `'${bare.replace(/'/g, "''")}'`];
}

/** The part of the query that counts the iterators over the large tables: 0 when there are none to name. */
function iteratorsOverLargeTables(names: readonly string[]): string {
  if (names.length === 0) return '0';
  const calls = ITERATOR_FUNCTIONS.map((name) => `${name}(`);
  return (
    `COALESCE(COUNTROWS(FILTER(m, SUMX(${list(calls)}, VAR f = [Value] RETURN ` +
    `SUMX(${list(names)}, VAR t = [Value] RETURN IF(CONTAINSSTRING([x], f & t & ","), 1, 0))) > 0)), 0)`
  );
}

/**
 * The text of a measure with every space, tab, line break and no-break space taken out and the letters in upper
 * case, which is what the counts below read. The variable holds the readable measures and nothing but this.
 */
const NORMALIZED_MEASURES =
  'DEFINE VAR m = ADDCOLUMNS(FILTER(INFO.VIEW.MEASURES(), NOT ISBLANK([Expression])), "x", ' +
  'UPPER(SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(SUBSTITUTE([Expression], " ", ""), UNICHAR(9), ""), UNICHAR(10), ""), UNICHAR(13), ""), UNICHAR(160), "")))';

function buildQuery(names: readonly string[]): string {
  const memberIterators =
    `SUMX(${list(MEMBER_ITERATORS)}, IF(CONTAINSSTRING([x], [Value]), 1, 0)) > 0 && ` +
    '(CONTAINSSTRING([x], "IF(") || CONTAINSSTRING([x], "SWITCH(") || CONTAINSSTRING([x], "FILTER("))';
  return [
    NORMALIZED_MEASURES,
    'EVALUATE ROW(',
    '"readableMeasures", COALESCE(COUNTROWS(m), 0),',
    `"iteratorsOverLargeTables", ${iteratorsOverLargeTables(names)},`,
    '"distinctCounts", COALESCE(COUNTROWS(FILTER(m, CONTAINSSTRING([x], "DISTINCTCOUNT(") || CONTAINSSTRING([x], "DISTINCTCOUNTNOBLANK("))), 0),',
    '"nestedCalculate", COALESCE(COUNTROWS(FILTER(m, LEN([x]) - LEN(SUBSTITUTE([x], "CALCULATE(", "")) >= 2 * LEN("CALCULATE("))), 0),',
    `"timeIntelligence", COALESCE(COUNTROWS(FILTER(m, SUMX(${list(ITS_FUNCTIONS)}, IF(CONTAINSSTRING([x], [Value]), 1, 0)) > 0)), 0),`,
    '"topNOrRank", COALESCE(COUNTROWS(FILTER(m, CONTAINSSTRING([x], "TOPN(") || CONTAINSSTRING([x], "RANKX(") || CONTAINSSTRING([x], "RANK("))), 0),',
    `"dynamicSegmentation", COALESCE(COUNTROWS(FILTER(m, ${memberIterators})), 0))`,
  ].join(' ');
}

/**
 * The query: one row of counts, over the measures whose expression can be read.
 * `largeTables` are the names of the large fact tables, the most important first.
 */
export function measureLogicQuery(largeTables: readonly string[]): string {
  let names: string[] = [];
  for (const table of largeTables.slice(0, MAX_LARGE_TABLES)) {
    const next = [...new Set([...names, ...nameForms(table)])];
    if (buildQuery(next).length <= LOGIC_QUERY_MAX_CHARS) names = next;
  }
  return buildQuery(names);
}
