/**
 * What a DAX query is, read from its text: the tables, columns and measures it names (checked against the model), the
 * kind of business question it asks (a total, a slice, a ranking, a time comparison …), the calculations it makes
 * (sum, average, count …) and how heavy its shape is (simple, medium, complex).
 *
 * The advisor labels its own queries with a tier; the app does not trust the label. A test plan is built to match what
 * the admin asked for (how many queries, how heavy), so the weight of each query comes from this reading.
 *
 * Complexity is structural: how many tables and columns a query reaches and which costly constructs it uses. It does not
 * see how many rows a table holds, so it ranks queries by shape and never says what they cost; the measured cost does.
 */
import type { Complexity } from './contracts';
import { lex, type Token } from './dax-lexer';
import { isDateColumn, type CatalogIndex } from './model-catalog';

/* ----------------------------------------------------------------------------------------- *
 * Labels
 * ----------------------------------------------------------------------------------------- */

/** The kinds of business question a query can ask. */
export type Shape = 'total' | 'slice' | 'cross-slice' | 'trend' | 'time-comparison' | 'ranking' | 'ratio' | 'filtered' | 'subtotals' | 'list';
export const SHAPES: readonly Shape[] = ['total', 'slice', 'cross-slice', 'trend', 'time-comparison', 'ranking', 'ratio', 'filtered', 'subtotals', 'list'];

/** The calculations a query makes. `measure` is a measure the model defines, whatever it adds up. */
export type Calc = 'measure' | 'sum' | 'average' | 'count' | 'distinct-count' | 'extreme';
export const CALCS: readonly Calc[] = ['measure', 'sum', 'average', 'count', 'distinct-count', 'extreme'];

export const SHAPE_LABEL: Record<Shape, string> = {
  total: 'Total',
  slice: 'Slice',
  'cross-slice': 'Cross-slice',
  trend: 'Trend',
  'time-comparison': 'Time comparison',
  ranking: 'Ranking',
  ratio: 'Ratio',
  filtered: 'Filtered',
  subtotals: 'Subtotals',
  list: 'List',
};

export const CALC_LABEL: Record<Calc, string> = {
  measure: 'Model measure',
  sum: 'Sum',
  average: 'Average',
  count: 'Count',
  'distinct-count': 'Distinct count',
  extreme: 'Minimum or maximum',
};

/* ----------------------------------------------------------------------------------------- *
 * Reading the query into a tree
 * ----------------------------------------------------------------------------------------- */

type Node =
  | { t: 'call'; name: string; args: Node[][] }
  | { t: 'col'; table: string; column: string }
  | { t: 'tab'; table: string; quoted: boolean }
  | { t: 'meas'; name: string }
  | { t: 'str'; value: string }
  | { t: 'num' }
  | { t: 'op'; text: string }
  | { t: 'word'; text: string }
  | { t: 'set'; args: Node[][] }
  | { t: 'def'; kind: string; name: string };

/** Words of the query syntax that are never a function, even when a bracket follows. */
const KEYWORDS = new Set(['EVALUATE', 'DEFINE', 'ORDER', 'BY', 'START', 'AT', 'VAR', 'RETURN', 'IN', 'ASC', 'DESC', 'MEASURE', 'COLUMN', 'TABLE', 'FUNCTION']);

const quotedName = (text: string) => text.slice(1, -1).replace(/''/g, "'");
const bracketName = (text: string) => text.slice(1, -1).replace(/\]\]/g, ']');
const stringValue = (text: string) => text.slice(1, -1).replace(/""/g, '"');
const lower = (value: string) => value.trim().toLowerCase();

function parse(tokens: Token[]): Node[][] {
  let i = 0;
  const parseArgs = (close: ')' | '}' | null): Node[][] => {
    const args: Node[][] = [[]];
    const current = () => args[args.length - 1];
    while (i < tokens.length) {
      const token = tokens[i];
      if (token.kind === 'punct') {
        i++;
        if (close !== null && token.text === close) return args;
        if (token.text === ',') args.push([]);
        else if (token.text === '(') current().push({ t: 'call', name: '', args: parseArgs(')') });
        else if (token.text === '{') current().push({ t: 'set', args: parseArgs('}') });
        else if (token.text !== ')' && token.text !== '}') current().push({ t: 'op', text: token.text });
        continue;
      }
      if (token.kind === 'string') {
        current().push({ t: 'str', value: stringValue(token.text) });
        i++;
        continue;
      }
      if (token.kind === 'number') {
        current().push({ t: 'num' });
        i++;
        continue;
      }
      if (token.kind === 'bracket') {
        current().push({ t: 'meas', name: bracketName(token.text) });
        i++;
        continue;
      }
      const next = tokens[i + 1];
      const table = token.kind === 'quoted' ? quotedName(token.text) : token.text;
      if (next?.kind === 'bracket' && !next.spaceBefore) {
        const previous = current()[current().length - 1];
        const defines = previous?.t === 'word' && (previous.text.toUpperCase() === 'MEASURE' || previous.text.toUpperCase() === 'COLUMN');
        if (defines) {
          current().pop();
          current().push({ t: 'def', kind: (previous as { text: string }).text.toUpperCase(), name: bracketName(next.text) });
        } else {
          current().push({ t: 'col', table, column: bracketName(next.text) });
        }
        i += 2;
        continue;
      }
      if (token.kind === 'quoted') {
        current().push({ t: 'tab', table, quoted: true });
        i++;
        continue;
      }
      const upper = token.text.toUpperCase();
      if (next?.kind === 'punct' && next.text === '(' && !KEYWORDS.has(upper)) {
        i += 2;
        current().push({ t: 'call', name: upper, args: parseArgs(')') });
        continue;
      }
      const previous = current()[current().length - 1];
      if (previous?.t === 'word' && (previous.text.toUpperCase() === 'VAR' || previous.text.toUpperCase() === 'TABLE')) {
        current().pop();
        current().push({ t: 'def', kind: previous.text.toUpperCase(), name: token.text });
      } else {
        current().push({ t: 'word', text: token.text });
      }
      i++;
    }
    return args;
  };
  return parseArgs(null);
}

/* ----------------------------------------------------------------------------------------- *
 * What the tree holds
 * ----------------------------------------------------------------------------------------- */

const TIME_FUNCTIONS = new Set(
  (
    'DATESYTD DATESQTD DATESMTD TOTALYTD TOTALQTD TOTALMTD SAMEPERIODLASTYEAR DATEADD PARALLELPERIOD DATESINPERIOD DATESBETWEEN ' +
    'PREVIOUSDAY PREVIOUSMONTH PREVIOUSQUARTER PREVIOUSYEAR NEXTDAY NEXTMONTH NEXTQUARTER NEXTYEAR STARTOFMONTH STARTOFQUARTER STARTOFYEAR ' +
    'ENDOFMONTH ENDOFQUARTER ENDOFYEAR OPENINGBALANCEMONTH OPENINGBALANCEQUARTER OPENINGBALANCEYEAR CLOSINGBALANCEMONTH CLOSINGBALANCEQUARTER ' +
    'CLOSINGBALANCEYEAR FIRSTDATE LASTDATE FIRSTNONBLANK LASTNONBLANK WINDOW OFFSET'
  ).split(' ')
);
const RANKING = new Set(['TOPN', 'RANKX', 'RANK', 'TOPNSKIP', 'TOPNPERLEVEL']);
const SET_FUNCTIONS = new Set(['UNION', 'EXCEPT', 'INTERSECT', 'CROSSJOIN', 'GENERATE', 'GENERATEALL', 'NATURALINNERJOIN', 'NATURALLEFTOUTERJOIN']);
const ROLLUPS = new Set(['ROLLUP', 'ROLLUPGROUP', 'ROLLUPADDISSUBTOTAL', 'ROLLUPISSUBTOTAL']);
const ITERATORS = new Set(['SUMX', 'AVERAGEX', 'COUNTX', 'COUNTAX', 'MINX', 'MAXX', 'MEDIANX', 'PRODUCTX', 'CONCATENATEX']);
const DISTINCT_COUNTS = new Set(['DISTINCTCOUNT', 'DISTINCTCOUNTNOBLANK', 'APPROXIMATEDISTINCTCOUNT']);
const CALCULATES = new Set(['CALCULATE', 'CALCULATETABLE']);
const FILTER_FUNCTIONS = new Set(['TREATAS', 'KEEPFILTERS', 'CONTAINSSTRING', 'CONTAINSSTRINGEXACT', 'SEARCH']);
/** Calls whose string arguments name a column of their result. */
const NAMING = new Set(['SUMMARIZECOLUMNS', 'SUMMARIZE', 'ADDCOLUMNS', 'SELECTCOLUMNS', 'ROW', 'GROUPBY', 'ROLLUPADDISSUBTOTAL', 'ROLLUPISSUBTOTAL', 'DATATABLE']);
const GROUPING = new Set(['SUMMARIZECOLUMNS', 'SUMMARIZE', 'GROUPBY']);
/** The column a table function makes, which a bare [Name] may refer to. */
const GENERATED_COLUMN: Record<string, string> = { GENERATESERIES: 'value', CALENDAR: 'date', CALENDARAUTO: 'date' };
/** Where VALUES(column) or DISTINCT(column) lists the members of a column, rather than counting or filtering by them. */
const LISTING_PARENTS = new Set(['ROOT', 'ADDCOLUMNS', 'SELECTCOLUMNS', 'TOPN', 'GENERATE', 'CROSSJOIN', 'UNION']);

interface Found {
  functions: Map<string, number>;
  columns: Map<string, { table: string; column: string }>;
  tables: Map<string, string>;
  bare: Map<string, string>;
  defined: Set<string>;
  aliases: Set<string>;
  aliasCount: number;
  /** Bare [Name]s that sit in the value of a named column ("Sales", [Sales]): the measure itself, not the column it names. */
  valued: Set<string>;
  groupers: Map<string, { table: string; column: string }>;
  calculates: number;
  maxCalculateDepth: number;
  vars: number;
  division: boolean;
  valueFilter: boolean;
  distinctRows: number;
  /** Words that may name a table without a column, as written. */
  words: Map<string, string>;
}

const colKey = (table: string, column: string) => `${lower(table)}\u0001${lower(column)}`;

function scan(root: Node[][]): Found {
  const found: Found = {
    functions: new Map(),
    columns: new Map(),
    tables: new Map(),
    bare: new Map(),
    defined: new Set(),
    aliases: new Set(),
    aliasCount: 0,
    valued: new Set(),
    groupers: new Map(),
    calculates: 0,
    maxCalculateDepth: 0,
    vars: 0,
    division: false,
    valueFilter: false,
    distinctRows: 0,
    words: new Map(),
  };
  const addGrouper = (node: Node) => {
    if (node.t === 'col') found.groupers.set(colKey(node.table, node.column), { table: node.table, column: node.column });
  };
  /** The bare [Name]s anywhere in an expression, however deep. */
  const bareNames = (nodes: Node[], into: Set<string>): void => {
    for (const node of nodes) {
      if (node.t === 'meas') into.add(lower(node.name));
      else if (node.t === 'call' || node.t === 'set') node.args.forEach((inner) => bareNames(inner, into));
    }
  };

  const scanArgs = (args: Node[][], fn: string, depth: number): void => {
    args.forEach((arg, index) => {
      if (NAMING.has(fn) && arg.length === 1 && arg[0].t === 'str') {
        found.aliases.add(lower(arg[0].value));
        found.aliasCount += 1;
        // "Sales Amount", [Sales Amount]: the name of the column is the name of the measure that fills it, and the measure is used.
        if (args[index + 1]) bareNames(args[index + 1], found.valued);
      }
      if (GROUPING.has(fn) && (fn === 'SUMMARIZECOLUMNS' || index >= 1) && arg.length === 1) {
        const only = arg[0];
        if (only.t === 'col') addGrouper(only);
        else if (only.t === 'call' && ROLLUPS.has(only.name)) only.args.forEach((rolled) => rolled.length === 1 && addGrouper(rolled[0]));
      }
      scanNodes(arg, fn, depth);
    });
  };

  const scanNodes = (nodes: Node[], fn: string, depth: number): void => {
    nodes.forEach((node, index) => {
      switch (node.t) {
        case 'call': {
          const name = node.name;
          const parent = name === '' ? fn : name;
          if (name !== '') found.functions.set(name, (found.functions.get(name) ?? 0) + 1);
          let inner = depth;
          if (CALCULATES.has(name)) {
            found.calculates += 1;
            inner = depth + 1;
            found.maxCalculateDepth = Math.max(found.maxCalculateDepth, inner);
          }
          if ((name === 'VALUES' || name === 'DISTINCT') && LISTING_PARENTS.has(fn) && node.args.length === 1 && node.args[0].length === 1) addGrouper(node.args[0][0]);
          if (name === 'COUNTROWS' && node.args[0]?.length === 1) {
            const only = node.args[0][0];
            if (only.t === 'call' && (only.name === 'DISTINCT' || only.name === 'VALUES')) found.distinctRows += 1;
          }
          if (FILTER_FUNCTIONS.has(name)) found.valueFilter = true;
          scanArgs(node.args, parent, inner);
          break;
        }
        case 'set':
          scanArgs(node.args, 'SET', depth);
          break;
        case 'col': {
          found.columns.set(colKey(node.table, node.column), { table: node.table, column: node.column });
          let next = index + 1;
          while (nodes[next]?.t === 'op' && /^[=<>!]$/.test((nodes[next] as { text: string }).text)) next += 1;
          const literal = nodes[next];
          if (next > index + 1 && (literal?.t === 'str' || literal?.t === 'num')) found.valueFilter = true;
          break;
        }
        case 'tab':
          found.tables.set(lower(node.table), node.table);
          break;
        case 'meas':
          found.bare.set(lower(node.name), node.name);
          break;
        case 'op':
          if (node.text === '/') found.division = true;
          break;
        case 'word':
          if (node.text.toUpperCase() === 'IN') found.valueFilter = true;
          else found.words.set(lower(node.text), node.text);
          break;
        case 'def':
          found.defined.add(lower(node.name));
          if (node.kind === 'VAR') found.vars += 1;
          break;
        default:
          break;
      }
    });
  };

  scanArgs(root, 'ROOT', 0);
  return found;
}

/* ----------------------------------------------------------------------------------------- *
 * The shape of a query
 * ----------------------------------------------------------------------------------------- */

export interface DaxShape {
  /** The tables the query names, as the model spells them. */
  tables: string[];
  /** The columns it names, as `Table[Column]`. */
  columns: string[];
  /** The model's measures it uses, as the model spells them. */
  measures: string[];
  /** The fact tables it reaches, by naming them or by using a measure that lives in one. */
  facts: string[];
  /** The dimension tables it reaches, by naming a column of one. */
  dimensions: string[];
  /** The columns it groups or lists by. */
  groupers: string[];
  functions: string[];
  shapes: Shape[];
  calcs: Calc[];
  complexity: Complexity;
  /** How many points the shape scored; 0 or 1 is simple, 2 or 3 medium, 4 and more complex. */
  points: number;
  /** What made the query this heavy, in a few words each. */
  why: string[];
  /** What the model does not have: an invented table, column or measure, each as the query wrote it. */
  unknown: string[];
  /** What the model really has where those names were looked for (its tables, the columns of the table that was named, its measures), so a name can be corrected and not guessed again. */
  hints: string[];
  /** Names the app could not check because the model's list of them is a cut. */
  unverified: number;
}

export const SIMPLE_MAX_POINTS = 1;
export const MEDIUM_MAX_POINTS = 3;

interface Scored {
  points: number;
  why: string[];
}

function score(found: Found, tables: number, columns: number): Scored {
  const why: string[] = [];
  let points = 0;
  const add = (amount: number, reason: string) => {
    points += amount;
    why.push(reason);
  };
  const has = (set: Set<string>) => [...found.functions.keys()].filter((name) => set.has(name));

  if (tables >= 4) add(3, `${tables} tables`);
  else if (tables === 3) add(2, '3 tables');
  else if (tables === 2) add(1, '2 tables');
  if (columns >= 8) add(2, `${columns} columns`);
  else if (columns >= 5) add(1, `${columns} columns`);

  const time = has(TIME_FUNCTIONS);
  if (time.length > 0) add(2, `time intelligence (${time[0].toLowerCase()})`);
  const ranking = has(RANKING);
  if (ranking.length > 0) add(2, `ranking (${ranking[0].toLowerCase()})`);
  const sets = has(SET_FUNCTIONS);
  if (sets.length > 0) add(2, `${sets[0].toLowerCase()} of tables`);
  if (has(ROLLUPS).length > 0) add(1, 'subtotals');
  const iterators = has(ITERATORS);
  if (iterators.length > 0) add(1, `row by row (${iterators[0].toLowerCase()})`);
  if (has(DISTINCT_COUNTS).length > 0 || found.distinctRows > 0) add(1, 'distinct count');
  if (found.maxCalculateDepth >= 2) add(1, 'nested CALCULATE');
  if (found.vars >= 2) add(1, `${found.vars} variables`);
  if (found.aliasCount >= 5) add(2, `${found.aliasCount} result columns`);
  else if (found.aliasCount >= 3) add(1, `${found.aliasCount} result columns`);
  return { points, why };
}

export const complexityOf = (points: number): Complexity => (points <= SIMPLE_MAX_POINTS ? 'simple' : points <= MEDIUM_MAX_POINTS ? 'medium' : 'complex');

const EMPTY_SHAPE: DaxShape = {
  tables: [],
  columns: [],
  measures: [],
  facts: [],
  dimensions: [],
  groupers: [],
  functions: [],
  shapes: [],
  calcs: [],
  complexity: 'simple',
  points: 0,
  why: [],
  unknown: [],
  hints: [],
  unverified: 0,
};

/** How many names a suggestion lists: enough to find the right one, few enough to read. */
const SUGGESTED_NAMES = 40;

const listNames = (names: string[]) =>
  names.length <= SUGGESTED_NAMES ? names.join(', ') : `${names.slice(0, SUGGESTED_NAMES).join(', ')} and ${names.length - SUGGESTED_NAMES} more`;

/**
 * Reads a query. With the model's catalog every name is checked and the fact and dimension tables it reaches are known;
 * without one the names are taken as written and nothing is reported as unknown.
 */
export function shapeOf(dax: string, index: CatalogIndex | null = null): DaxShape {
  const lexed = lex(dax);
  if ('error' in lexed) return { ...EMPTY_SHAPE };
  const found = scan(parse(lexed.tokens));

  const unknown: string[] = [];
  const hints = new Set<string>();
  const hintTables = () => index && hints.add(`tables: ${listNames(index.catalog.tables.map((t) => t.name))}`);
  const hintColumns = (table: { name: string; columns: { name: string }[] }) => hints.add(`columns of "${table.name}": ${listNames(table.columns.map((c) => c.name))}`);
  const hintMeasures = () => {
    if (!index) return;
    hints.add(index.measureNames.length > 0 ? `measures of the model: ${listNames(index.measureNames)}` : 'the model has no measures: write the calculation over a column, such as SUM(\'Table\'[Column])');
  };
  let unverified = 0;
  const tableNames = new Map<string, string>();
  const columnNames = new Map<string, string>();
  const measureNames = new Map<string, string>();
  const measureHomes = new Set<string>();

  const addTable = (name: string) => tableNames.set(lower(name), name);
  const takeMeasure = (name: string): boolean => {
    const measure = index?.measure(name);
    if (!measure) return false;
    measureNames.set(lower(measure.name), measure.name);
    measureHomes.add(measure.table);
    return true;
  };

  for (const ref of found.columns.values()) {
    if (!index) {
      addTable(ref.table);
      columnNames.set(colKey(ref.table, ref.column), `${ref.table}[${ref.column}]`);
      continue;
    }
    const table = index.table(ref.table);
    if (!table) {
      if (index.catalog.complete) {
        unknown.push(`${ref.table}[${ref.column}]: there is no table "${ref.table}"`);
        hintTables();
      } else unverified += 1;
      continue;
    }
    addTable(table.name);
    const column = index.column(table, ref.column);
    if (column === 'unknown') {
      unverified += 1;
      columnNames.set(colKey(table.name, ref.column), `${table.name}[${ref.column}]`);
    } else if (column) {
      columnNames.set(colKey(table.name, column.name), `${table.name}[${column.name}]`);
    } else if (!takeMeasure(ref.column)) {
      unknown.push(`${table.name}[${ref.column}]: "${table.name}" has no column or measure "${ref.column}"`);
      hintColumns(table);
      const elsewhere = index.tablesWithColumn(ref.column).map((t) => t.name);
      if (elsewhere.length > 0) hints.add(`a column "${ref.column}" is in: ${listNames(elsewhere)}`);
      if (index.measureNames.length > 0) hintMeasures();
    }
  }
  for (const ref of found.tables.values()) {
    if (!index) addTable(ref);
    else {
      const table = index.table(ref);
      if (table) addTable(table.name);
      else if (index.catalog.complete) {
        unknown.push(`'${ref}': there is no table "${ref}"`);
        hintTables();
      } else unverified += 1;
    }
  }
  // A table named without a column (COUNTROWS(Sales)) is a bare word: it counts when the model has such a table.
  if (index) {
    for (const word of found.words.values()) {
      const table = index.table(word);
      if (table && !found.defined.has(lower(word))) addTable(table.name);
    }
  }
  for (const name of found.bare.values()) {
    const key = lower(name);
    // A name the query gave to a column is a reference to that column (ORDER BY [Sales]), unless the same name is also the measure that fills it.
    if ((found.aliases.has(key) && !found.valued.has(key)) || found.defined.has(key)) continue;
    if (!index) {
      measureNames.set(key, name);
      continue;
    }
    if (takeMeasure(name)) continue;
    // A bare [Name] can also be a column of the row an iterator or FILTER hands over, or of a table function's result.
    if (index.tablesWithColumn(name).length > 0) continue;
    if ([...found.functions.keys()].some((f) => GENERATED_COLUMN[f] === key)) continue;
    if (index.catalog.complete) {
      unknown.push(`[${name}]: the model has no measure or column "${name}"`);
      hintMeasures();
    } else unverified += 1;
  }

  const tables = [...tableNames.values()];
  const columns = [...columnNames.values()];
  const tableOf = (name: string) => index?.table(name);
  const facts = new Set<string>();
  const dimensions = new Set<string>();
  for (const name of tables) {
    const table = tableOf(name);
    if (table?.kind === 'fact') facts.add(table.name);
    if (table?.kind === 'dimension') dimensions.add(table.name);
  }
  for (const home of measureHomes) {
    const table = tableOf(home);
    if (table?.kind === 'fact') facts.add(table.name);
  }

  const groupers = [...found.groupers.values()].map((g) => {
    const table = index?.table(g.table);
    return `${table?.name ?? g.table}[${g.column}]`;
  });
  const functions = [...found.functions.keys()];
  const has = (set: Set<string>) => functions.some((name) => set.has(name));
  const dateGroup = [...found.groupers.values()].some((g) => {
    const table = index?.table(g.table);
    const column = table?.columns.find((c) => lower(c.name) === lower(g.column));
    return isDateColumn(column ?? { name: g.column, type: '' });
  });
  const hasMeasureTerms = measureNames.size > 0 || found.aliasCount > 0 || functions.some((f) => /^(SUM|AVERAGE|COUNT|MIN|MAX|DISTINCTCOUNT)/.test(f));

  const shapes = new Set<Shape>();
  if (found.groupers.size === 0 && hasMeasureTerms) shapes.add('total');
  if (found.groupers.size >= 1) shapes.add('slice');
  if (found.groupers.size >= 2) shapes.add('cross-slice');
  if (dateGroup) shapes.add('trend');
  if (has(TIME_FUNCTIONS)) shapes.add('time-comparison');
  if (has(RANKING)) shapes.add('ranking');
  if (functions.includes('DIVIDE') || found.division) shapes.add('ratio');
  if (found.valueFilter) shapes.add('filtered');
  if (has(ROLLUPS)) shapes.add('subtotals');
  if (found.groupers.size >= 1 && measureNames.size === 0 && !hasMeasureTerms) shapes.add('list');

  const calcs = new Set<Calc>();
  if (measureNames.size > 0) calcs.add('measure');
  if (functions.includes('SUM') || functions.includes('SUMX')) calcs.add('sum');
  if (functions.some((f) => f === 'AVERAGE' || f === 'AVERAGEX' || f === 'MEDIAN' || f === 'MEDIANX')) calcs.add('average');
  if (functions.some((f) => f === 'COUNT' || f === 'COUNTA' || f === 'COUNTBLANK' || f === 'COUNTX' || f === 'COUNTAX')) calcs.add('count');
  if ((found.functions.get('COUNTROWS') ?? 0) > found.distinctRows) calcs.add('count');
  if (has(DISTINCT_COUNTS) || found.distinctRows > 0) calcs.add('distinct-count');
  if (functions.some((f) => f === 'MIN' || f === 'MAX' || f === 'MINX' || f === 'MAXX' || f === 'MINA' || f === 'MAXA')) calcs.add('extreme');

  const { points, why } = score(found, tables.length, columns.length);
  return {
    tables,
    columns,
    measures: [...measureNames.values()],
    facts: [...facts],
    dimensions: [...dimensions],
    groupers,
    functions,
    shapes: SHAPES.filter((s) => shapes.has(s)),
    calcs: CALCS.filter((c) => calcs.has(c)),
    complexity: complexityOf(points),
    points,
    why,
    unknown,
    hints: [...hints],
    unverified,
  };
}
