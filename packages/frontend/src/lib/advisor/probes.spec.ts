import { describe, expect, it } from 'vitest';

import { createUniform } from '@/lib/planner/rng';

import { ProbePlanResultSchema, type ProbePlanRequest, type QueryTier } from './contracts';
import {
  MAX_PROBE_DAX_LENGTH,
  ProbeGate,
  analyzeDax,
  buildProbePlan,
  classifyQuery,
  planResult,
  validateProbeDax,
  type ProbePlan,
} from './probes';

const NOW = new Date('2026-11-13T18:00:00.000Z');
const MODEL_ID = '5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab';

/* ----------------------------------------------------------------------------------------- *
 * Query fixtures
 * ----------------------------------------------------------------------------------------- */

const TOTAL = `EVALUATE ROW("total", SUM(Sales[Amount]))`;
const BY_YEAR = `EVALUATE SUMMARIZECOLUMNS('Date'[Year], "sales", SUM(Sales[Amount])) ORDER BY 'Date'[Year]`;
const SHARE = `DEFINE
  MEASURE Sales[Share] = DIVIDE(SUM(Sales[Amount]), CALCULATE(SUM(Sales[Amount]), ALL(Sales)))
EVALUATE
  SUMMARIZECOLUMNS(Product[Category], "share", [Share])`;

const META_COUNTS = `EVALUATE ROW("measures", COUNTROWS(INFO.VIEW.MEASURES()), "dq", COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "DirectQuery")))`;
const META_TABLES = `EVALUATE INFO.VIEW.TABLES() ORDER BY [Name]`;

describe('classifyQuery', () => {
  it.each([
    ['the brief: counts of measures and DirectQuery tables', META_COUNTS],
    ['the brief: whole table with ORDER BY', META_TABLES],
    ['INFO.VIEW.COLUMNS', `EVALUATE INFO.VIEW.COLUMNS()`],
    ['INFO.VIEW.MEASURES', `EVALUATE INFO.VIEW.MEASURES()`],
    ['INFO.VIEW.RELATIONSHIPS', `EVALUATE INFO.VIEW.RELATIONSHIPS()`],
    ['INFO.FUNCTIONS', `EVALUATE INFO.FUNCTIONS()`],
    ['lower case', `evaluate info.view.tables() order by [name]`],
    ['ROW with COUNTROWS', `EVALUATE ROW("n", COUNTROWS(INFO.VIEW.TABLES()))`],
    ['SELECTCOLUMNS', `EVALUATE SELECTCOLUMNS(INFO.VIEW.TABLES(), "t", [Name], "m", [StorageMode])`],
    ['FILTER on two columns', `EVALUATE FILTER(INFO.VIEW.RELATIONSHIPS(), [FromCardinality] = "Many" && [ToCardinality] = "Many")`],
    ['FILTER on a bidirectional relationship', `EVALUATE FILTER(INFO.VIEW.RELATIONSHIPS(), [CrossFilteringBehavior] = "BothDirections" && [IsActive])`],
    ['TOPN with a sort direction', `EVALUATE TOPN(5, INFO.VIEW.COLUMNS(), [ID], DESC)`],
    ['ADDCOLUMNS with LEN', `EVALUATE ADDCOLUMNS(INFO.VIEW.TABLES(), "len", LEN([Name]))`],
    ['SUMMARIZE', `EVALUATE SUMMARIZE(INFO.VIEW.TABLES(), [StorageMode], "n", COUNTROWS(INFO.VIEW.TABLES()))`],
    ['SEARCH', `EVALUATE FILTER(INFO.VIEW.MEASURES(), SEARCH("sales", [Name], 1, 0) > 0)`],
    ['IF', `EVALUATE ROW("size", IF(COUNTROWS(INFO.VIEW.TABLES()) > 10, "big", "small"))`],
    ['UNION of two INFO tables', `EVALUATE UNION(SELECTCOLUMNS(INFO.VIEW.TABLES(), "n", [Name]), SELECTCOLUMNS(INFO.VIEW.MEASURES(), "n", [Name]))`],
    ['CONCATENATEX', `EVALUATE ROW("names", CONCATENATEX(FILTER(INFO.VIEW.TABLES(), [IsHidden] = FALSE()), [Name], ", "))`],
    ['ORDER BY an alias the query defines', `EVALUATE SELECTCOLUMNS(INFO.VIEW.TABLES(), "t", [Name]) ORDER BY [t] DESC`],
    ['ORDER BY with START AT', `EVALUATE INFO.VIEW.TABLES() ORDER BY [ID] START AT 5`],
    ['VAR in a DEFINE block', `DEFINE VAR dq = FILTER(INFO.VIEW.TABLES(), [StorageMode] = "DirectQuery") EVALUATE ROW("n", COUNTROWS(dq))`],
    ['VAR inside the expression', `EVALUATE VAR t = INFO.VIEW.TABLES() RETURN ROW("n", COUNTROWS(t))`],
    ['a comment that mentions a table', `EVALUATE INFO.VIEW.TABLES() // 'Sales'[Amount]`],
    ['a string that mentions a table', `EVALUATE FILTER(INFO.VIEW.TABLES(), [Name] = "'Sales'[Amount]")`],
    ['a block comment before the query', `/* 'Sales'[Amount] */ EVALUATE INFO.VIEW.TABLES()`],
    ['NOT in front of a column', `EVALUATE ROW("n", COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), NOT [IsActive])))`],
    ['NOT in front of a function', `EVALUATE ROW("n", COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT ISBLANK([Expression]))))`],
    ['NOT written as a function', `EVALUATE ROW("n", COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT([IsHidden]))))`],
    ['a column read inside nested functions of a FILTER', `EVALUATE ROW("n", COUNTROWS(FILTER(INFO.VIEW.TABLES(), IF([IsHidden], TRUE(), FALSE()))))`],
    ['a column read by SUMX and MAXX', `EVALUATE ROW("a", COALESCE(SUMX(INFO.VIEW.TABLES(), IF([IsHidden], 1, 0)), 0), "b", MAXX(INFO.VIEW.TABLES(), [ID]))`],
    ['GROUPBY with CURRENTGROUP', `EVALUATE GROUPBY(INFO.VIEW.TABLES(), [StorageMode], "n", COUNTX(CURRENTGROUP(), 1))`],
    ['a VAR that holds an aggregate', `DEFINE VAR newest = MAXX(INFO.VIEW.TABLES(), [ID]) EVALUATE ROW("newest", newest)`],
    ['an expression after ORDER BY', `EVALUATE INFO.VIEW.TABLES() ORDER BY LEN([Name]) DESC, [ID]`],
    [
      'the skill: storage modes and calculated tables',
      `EVALUATE ROW("tables", COUNTROWS(INFO.VIEW.TABLES()), "import", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Import")), 0), "directQuery", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "DirectQuery")), 0), "dual", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Dual")), 0), "directLake", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), [StorageMode] = "Direct Lake")), 0), "calcTables", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT ISBLANK([Expression]) && ISBLANK([CalculationGroupPrecedence]))), 0), "calcGroups", COALESCE(COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT ISBLANK([CalculationGroupPrecedence]))), 0))`,
    ],
    [
      'the skill: relationships',
      `EVALUATE ROW("relationships", COUNTROWS(INFO.VIEW.RELATIONSHIPS()), "manyToMany", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), [FromCardinality] = "Many" && [ToCardinality] = "Many")), 0), "bidirectional", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), [CrossFilteringBehavior] = "BothDirections")), 0), "inactive", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), NOT [IsActive])), 0))`,
    ],
    [
      'the skill: columns and measures',
      `EVALUATE ROW("columns", COUNTROWS(INFO.VIEW.COLUMNS()), "calculatedColumns", COALESCE(COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [Type] = "Calculated")), 0), "measures", COUNTROWS(INFO.VIEW.MEASURES()), "measuresWithExpression", COALESCE(COUNTROWS(FILTER(INFO.VIEW.MEASURES(), NOT ISBLANK([Expression]))), 0))`,
    ],
  ])('metadata: %s', (_name, dax) => {
    expect(classifyQuery(dax)).toBe('metadata');
  });

  it.each([
    ['the brief: aggregate over user tables', `EVALUATE SUMMARIZECOLUMNS('Date'[Year], "s", SUM(Sales[Amount]))`],
    ['INFO mixed with a quoted table', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", SUM('Sales'[Amount]))`],
    ['INFO mixed with a qualified column', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", SUM(Sales[Amount]))`],
    ['a qualified column with a space before the bracket', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", SUM(Sales [Amount]))`],
    ['an unquoted table name', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", COUNTROWS(Sales))`],
    ['a quoted table name without a column', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", COUNTROWS('Sales'))`],
    ['a table called Currency', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", COUNTROWS(Currency))`],
    ['a table called Desc', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", COUNTROWS(Desc))`],
    ['a bare measure next to INFO', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", [Total Sales])`],
    ['a bare measure after the INFO call', `EVALUATE ROW("a", [Revenue], "b", COUNTROWS(INFO.VIEW.TABLES()))`],
    ['a bare measure inside a FILTER over INFO', `EVALUATE FILTER(INFO.VIEW.TABLES(), [Revenue] > 0)`],
    ['an INFO column read outside any table row', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", [Name])`],
    ['an INFO column read in IF outside any table row', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", IF([IsHidden], 1, 0))`],
    ['an INFO column read before the iterating function opens', `EVALUATE ROW("a", [Name], "b", COUNTROWS(FILTER(INFO.VIEW.TABLES(), TRUE())))`],
    ['NOT in front of a bare measure', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", NOT [Is Big])`],
    ['NOT in front of a qualified column', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", NOT Sales[Flag])`],
    ['NOT in front of an unquoted table', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", NOT Sales)`],
    ['CALCULATE', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", CALCULATE(1))`],
    ['GENERATESERIES', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", COUNTROWS(GENERATESERIES(1, 100000000)))`],
    ['COLUMNSTATISTICS', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", COUNTROWS(COLUMNSTATISTICS()))`],
    ['a user-defined function', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", MyLib.Heavy())`],
    ['a model measure defined in DEFINE', `DEFINE MEASURE Sales[M] = 1 EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()))`],
    ['a VAR used outside the parentheses that declare it', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", (VAR Sales = 1 RETURN Sales), "c", COUNTROWS(Sales))`],
    ['a VAR used before it is declared', `EVALUATE ROW("c", COUNTROWS(Sales), "a", COUNTROWS(INFO.VIEW.TABLES())) // VAR Sales`],
    ['INFO only in a string', `EVALUATE ROW("a", "INFO.VIEW.TABLES()")`],
    ['INFO only in a comment', `// INFO.VIEW.TABLES()\nEVALUATE ROW("x", 1)`],
    ['INFO without a call', `EVALUATE INFO.VIEW.TABLES`],
    ['no INFO at all', `EVALUATE ROW("x", 1)`],
    ['a table constructor', `EVALUATE {1}`],
    ['COLUMNSTATISTICS alone', `EVALUATE COLUMNSTATISTICS()`],
    ['a long metadata query (more than 2000 characters)', `EVALUATE ROW("n", COUNTROWS(INFO.VIEW.TABLES())${' + 1'.repeat(500)})`],
  ])('probe: %s', (_name, dax) => {
    expect(classifyQuery(dax)).toBe('probe');
  });

  it('allows a metadata query up to 2000 characters', () => {
    const pad = (count: number) => `EVALUATE ROW("n", COUNTROWS(INFO.VIEW.TABLES())${' + 1'.repeat(count)})`;
    const atLimit = pad(488);
    expect(atLimit.length).toBe(2000);
    expect(classifyQuery(atLimit)).toBe('metadata');
    expect(classifyQuery(`${atLimit} `)).toBe('probe');
    expect(classifyQuery(pad(489))).toBe('probe');
  });

  describe('why a query is not metadata', () => {
    const why = (dax: string) => analyzeDax(dax).notMetadata;

    it.each([
      ['a quoted table', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", SUM('Sales'[Amount]))`, /refers to the table 'Sales'/],
      ['an unquoted table', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", COUNTROWS(Sales))`, /refers to Sales, which could be a table/],
      ['a qualified column', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", SUM(Sales[Amount]))`, /refers to Sales/],
      ['a bare measure', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", [Total Sales])`, /\[Total Sales\] is not a column of an INFO function/],
      ['a name of an INFO column outside a table row', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", [Name])`, /\[Name\] is not read from the rows of a table/],
      ['a function that computes', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", CALCULATE(1))`, /calls CALCULATE/],
      ['a query without INFO', `EVALUATE ROW("x", 1)`, /no INFO function call/],
      ['a long query', `EVALUATE ROW("n", COUNTROWS(INFO.VIEW.TABLES())${' + 1'.repeat(500)})`, /longer than 2000 characters/],
    ])('says so for %s', (_name, dax, expected) => {
      expect(why(dax)).toMatch(expected);
    });

    it('is null for metadata and for invalid queries', () => {
      expect(why(META_TABLES)).toBeNull();
      expect(why('EVALUATE ROW("a", 1) EVALUATE ROW("b", 2)')).toBeNull();
      expect(analyzeDax(META_TABLES)).toMatchObject({ kind: 'metadata', reason: null, notMetadata: null });
      expect(analyzeDax(TOTAL)).toMatchObject({ kind: 'probe', reason: null });
    });
  });

  describe('typical queries of the agent, all of which run on a live model', () => {
    it.each([
      `EVALUATE SELECTCOLUMNS(INFO.VIEW.TABLES(), "Name", [Name], "StorageMode", [StorageMode])`,
      `EVALUATE SUMMARIZE(INFO.VIEW.TABLES(), [StorageMode], "Count", COUNTROWS(INFO.VIEW.TABLES()))`,
      `EVALUATE TOPN(10, INFO.VIEW.MEASURES(), [Name], ASC)`,
      `EVALUATE FILTER(INFO.VIEW.COLUMNS(), [Type] = "Calculated")`,
      `EVALUATE ROW("m", COUNTROWS(FILTER(INFO.VIEW.MEASURES(), [IsHidden] = FALSE)))`,
      `EVALUATE ROW("cnt", COUNTROWS(FILTER(INFO.VIEW.TABLES(), [IsHidden] = TRUE())))`,
      `EVALUATE ROW("DirectLake", COUNTROWS(FILTER(INFO.VIEW.TABLES(), CONTAINSSTRING([StorageMode], "Direct Lake"))))`,
      `EVALUATE INFO.VIEW.RELATIONSHIPS() ORDER BY [FromTable], [ToTable]`,
      `EVALUATE SELECTCOLUMNS(FILTER(INFO.VIEW.RELATIONSHIPS(), [IsActive] = FALSE), "From", [FromTable] & "[" & [FromColumn] & "]")`,
      `EVALUATE TOPN(5, SELECTCOLUMNS(INFO.VIEW.COLUMNS(), "Table", [Table], "Col", [Name]), [Table])`,
      `EVALUATE DISTINCT(SELECTCOLUMNS(INFO.VIEW.COLUMNS(), "DataType", [DataType]))`,
      `EVALUATE ROW("MaxCols", MAXX(INFO.VIEW.TABLES(), COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [Table] = [Name]))))`,
      `EVALUATE ROW("x", ROUND(DIVIDE(COUNTROWS(INFO.VIEW.COLUMNS()), COUNTROWS(INFO.VIEW.TABLES())), 1))`,
      `EVALUATE ROW("hasCalcGroups", IF(COUNTROWS(FILTER(INFO.VIEW.TABLES(), NOT ISBLANK([CalculationGroupPrecedence]))) > 0, TRUE(), FALSE()))`,
      `EVALUATE ROW("n", COUNTROWS(FILTER(INFO.VIEW.TABLES(), [Name] IN {"Date", "Calendar"})))`,
      `EVALUATE FILTER(INFO.VIEW.TABLES(), LEFT([Name], 2) = "dm")`,
      `EVALUATE FILTER(INFO.VIEW.COLUMNS(), [IsHidden] = FALSE() && [Type] <> "RowNumber")`,
      `EVALUATE ROW("tables", COUNTROWS(INFO.VIEW.TABLES()));`,
      `EVALUATE TOPN(3, SUMMARIZE(INFO.VIEW.COLUMNS(), [Table], "cols", COUNTROWS(INFO.VIEW.COLUMNS())), [cols], DESC)`,
      `EVALUATE ADDCOLUMNS(SUMMARIZE(INFO.VIEW.COLUMNS(), [Table]), "n", LEN([Table]))`,
      `EVALUATE ROW("names", CONCATENATEX(TOPN(3, INFO.VIEW.TABLES(), [ID]), [Name], ", "))`,
      `EVALUATE ROW("v", SWITCH(TRUE(), COUNTROWS(INFO.VIEW.TABLES()) > 100, "large", COUNTROWS(INFO.VIEW.TABLES()) > 20, "medium", "small"))`,
      `EVALUATE FILTER(INFO.VIEW.MEASURES(), ISBLANK([Description]))`,
      `EVALUATE ROW("x", COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [DataType] = "Text" && NOT [IsHidden])))`,
    ])('%s', (dax) => {
      expect(classifyQuery(dax)).toBe('metadata');
    });
  });

  describe('INFO columns', () => {
    // Columns returned by the engine for each function, read from a live model.
    const columns: Record<string, string[]> = {
      'INFO.VIEW.TABLES': 'ID Name Model DataCategory Description IsHidden StorageMode TableStorage Expression ShowAsVariationOnly IsPrivate CalculationGroupPrecedence LineageTag'.split(' '),
      'INFO.VIEW.COLUMNS': 'ID Name Table DataType DataCategory Description IsHidden IsUnique IsKey IsNullable Alignment SummarizeBy ColumnStorage Type SourceColumn Expression FormatString IsAvailableInMDX SortByColumn GroupingBehavior SourceProviderType DisplayFolder AlternateOf LineageTag StringIndexingBehavior FullTextIndexingBehavior'.split(' '),
      'INFO.VIEW.MEASURES': 'ID Name Table Description DataType Expression FormatString IsHidden State KPIID IsSimpleMeasure DisplayFolder DetailRowsDefinition DataCategory FormatStringDefinition LineageTag'.split(' '),
      'INFO.VIEW.RELATIONSHIPS': 'ID Name Relationship Model IsActive CrossFilteringBehavior RelyOnReferentialIntegrity FromTable FromColumn FromCardinality ToTable ToColumn ToCardinality State SecurityFilteringBehavior'.split(' '),
      'INFO.FUNCTIONS': 'FUNCTION_NAME DESCRIPTION PARAMETER_LIST RETURN_TYPE ORIGIN INTERFACE_NAME LIBRARY_NAME DLL_NAME HELP_FILE HELP_CONTEXT OBJECT CAPTION PARAMETERINFO DIRECTQUERY_PUSHABLE VISUAL_CALCULATIONS_INFO'.split(' '),
    };

    it.each(Object.entries(columns))('accepts every column of %s as a bare reference', (fn, names) => {
      for (const name of names) {
        expect(classifyQuery(`EVALUATE SELECTCOLUMNS(${fn}(), "x", [${name}])`), `${fn}[${name}]`).toBe('metadata');
        expect(classifyQuery(`EVALUATE SELECTCOLUMNS(${fn}(), "x", [${name.toLowerCase()}])`), `${fn}[${name}] in lower case`).toBe('metadata');
      }
    });

    it('does not accept a name that is not an INFO column', () => {
      expect(classifyQuery(`EVALUATE SELECTCOLUMNS(INFO.VIEW.TABLES(), "x", [Total Sales])`)).toBe('probe');
      expect(classifyQuery(`EVALUATE SELECTCOLUMNS(INFO.VIEW.TABLES(), "x", [Revenue])`)).toBe('probe');
    });
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '  \n\t '],
    ['comment only', '// EVALUATE INFO.VIEW.TABLES()'],
    ['no EVALUATE', 'ROW("a", 1)'],
    ['two EVALUATE statements', 'EVALUATE ROW("a", 1) EVALUATE ROW("b", 2)'],
    ['two metadata statements', 'EVALUATE INFO.VIEW.TABLES() EVALUATE INFO.VIEW.COLUMNS()'],
    ['an unclosed string', 'EVALUATE ROW("a, 1)'],
    ['a control character', 'EVALUATE INFO.VIEW.TABLES()\u0007'],
    ['not text', undefined as unknown as string],
    ['a number', 42 as unknown as string],
  ])('invalid: %s', (_name, dax) => {
    expect(classifyQuery(dax)).toBe('invalid');
  });
});

describe('validateProbeDax', () => {
  const ok = (dax: string) => {
    const result = validateProbeDax(dax);
    if (!result.ok) throw new Error(`expected a valid probe, got: ${result.reason}`);
    return result.normalized;
  };
  const refused = (dax: string) => {
    const result = validateProbeDax(dax);
    if (result.ok) throw new Error('expected the query to be refused');
    return result.reason;
  };

  describe('accepts', () => {
    it.each([
      ['a plain aggregate', TOTAL],
      ['a grouped query with ORDER BY', BY_YEAR],
      ['a DEFINE block before EVALUATE', SHARE],
      ['lower-case keywords', `define measure Sales[x] = 1 evaluate row("a", [x])`],
      ['ORDER BY and START AT', `EVALUATE SUMMARIZECOLUMNS('Date'[Year], "s", SUM(Sales[Amount])) ORDER BY 'Date'[Year] START AT 2020`],
      ['a table constructor', `EVALUATE {1, 2, 3}`],
      ['an EVALUATE that only appears in a string and a comment as well', `EVALUATE ROW("EVALUATE", 1) // EVALUATE`],
      ['an EVALUATE inside a block comment as well', `/* EVALUATE x */ EVALUATE ROW("a", 1)`],
      ['a column called Evaluate', `EVALUATE ROW("a", SUM(Sales[Evaluate]))`],
      ['a table called Evaluate', `EVALUATE ROW("a", COUNTROWS('Evaluate'))`],
      ['longer identifiers that contain the keyword', `EVALUATE ROW("a", EVALUATEX(1))`],
      ['tabs and carriage returns', `EVALUATE\r\n\tROW("a",\t1)\r\n`],
      ['doubled quotes in a string', `EVALUATE ROW("say ""EVALUATE"" twice", 1)`],
      ['doubled quotes in a table name', `EVALUATE ROW("a", COUNTROWS('Bob''s EVALUATE'))`],
      ['a bracket name with ]]', `EVALUATE ROW("a", SUM(Sales[a]]EVALUATE]))`],
      ['comment markers inside a string', `EVALUATE ROW("a -- b // c /* d", 1)`],
      ['comment markers inside a bracket name', `EVALUATE ROW("a", SUM(Sales[Net -- gross // x]))`],
      ['comment markers inside a table name', `EVALUATE ROW("a", COUNTROWS('A // B'))`],
      ['exactly 4000 characters', `EVALUATE ROW("a", 1${' + 1'.repeat(995)})`],
    ])('%s', (_name, dax) => {
      expect(ok(dax).length).toBeGreaterThan(0);
    });
  });

  describe('normalizes', () => {
    it.each([
      ['collapses whitespace and trims', '  EVALUATE   ROW("a",\n   1)  ', 'EVALUATE ROW("a", 1)'],
      ['strips a // comment up to the line end only', 'EVALUATE ROW("a", 1) // note\nORDER BY [a]', 'EVALUATE ROW("a", 1) ORDER BY [a]'],
      ['strips a -- comment', 'EVALUATE ROW("a", 1) -- note\n', 'EVALUATE ROW("a", 1)'],
      ['strips a block comment, keeping a separator', 'EVALUATE ROW("a",1)/*x*/ORDER BY [a]', 'EVALUATE ROW("a",1) ORDER BY [a]'],
      ['strips a multi-line block comment', 'EVALUATE\n/* one\ntwo */\nROW("a", 1)', 'EVALUATE ROW("a", 1)'],
      ['strips a comment at the start', '// first\nEVALUATE ROW("a", 1)', 'EVALUATE ROW("a", 1)'],
      ['ends a // comment at a carriage return', 'EVALUATE ROW("a", 1) // note\rORDER BY [a]', 'EVALUATE ROW("a", 1) ORDER BY [a]'],
      ['keeps whitespace inside a string', 'EVALUATE ROW("a   b", 1)', 'EVALUATE ROW("a   b", 1)'],
      ['keeps whitespace inside a bracket name', 'EVALUATE ROW("a", [My   Measure])', 'EVALUATE ROW("a", [My   Measure])'],
      ['keeps comment markers inside strings', 'EVALUATE ROW("// x", 1)', 'EVALUATE ROW("// x", 1)'],
      ['keeps the case of the text', 'Evaluate Row("A", 1)', 'Evaluate Row("A", 1)'],
    ])('%s', (_name, dax, expected) => {
      expect(ok(dax)).toBe(expected);
    });

    it('is idempotent', () => {
      for (const dax of [TOTAL, BY_YEAR, SHARE, `  EVALUATE /* a */ ROW("x  y", 1) -- z`]) {
        const once = ok(dax);
        expect(ok(once)).toBe(once);
      }
    });
  });

  describe('refuses', () => {
    it.each([
      ['an empty query', '', /empty/i],
      ['only a comment', '// EVALUATE ROW(1)', /empty/i],
      ['text instead of EVALUATE', 'ROW("a", 1)', /EVALUATE/],
      ['EVALUATE only in a string', 'ROW("EVALUATE", 1)', /EVALUATE/],
      ['EVALUATE only in a comment', '/* EVALUATE */ ROW("a", 1)', /EVALUATE/],
      ['EVALUATE only in a bracket name', 'ROW([EVALUATE], 1)', /EVALUATE/],
      ['two EVALUATE statements', 'EVALUATE ROW("a", 1) EVALUATE ROW("b", 2)', /more than one EVALUATE/],
      ['two EVALUATE statements with different case', 'evaluate ROW("a", 1) Evaluate ROW("b", 2)', /more than one EVALUATE/],
      ['two statements split by a comment line', 'EVALUATE ROW("a", 1)\n// next\nEVALUATE ROW("b", 2)', /more than one EVALUATE/],
      ['an EVALUATE inside parentheses', 'ROW("a", (EVALUATE 1))', /top level/],
      ['something other than DEFINE before EVALUATE', 'SELECT 1 EVALUATE ROW("a", 1)', /DEFINE/],
      ['a DEFINE after EVALUATE', 'EVALUATE ROW("a", 1) DEFINE MEASURE Sales[x] = 1', /DEFINE/],
      ['two DEFINE blocks', 'DEFINE MEASURE Sales[x] = 1 DEFINE MEASURE Sales[y] = 2 EVALUATE ROW("a", [x])', /DEFINE/],
      ['DEFINE with nothing in it', 'DEFINE EVALUATE ROW("a", 1)', /DEFINE/],
      ['EVALUATE without an expression', 'EVALUATE', /table expression/],
      ['EVALUATE with only a comment after it', 'EVALUATE // nothing', /table expression/],
      ['an unclosed parenthesis', 'EVALUATE ROW("a", (1)', /balanced/],
      ['an extra closing parenthesis', 'EVALUATE ROW("a", 1))', /balanced/],
      ['crossed brackets', 'EVALUATE {1, (2}', /balanced/],
      ['an unclosed brace', 'EVALUATE {1, 2', /balanced/],
      ['an unclosed string', 'EVALUATE ROW("a, 1)', /string/],
      ['an unclosed table name', `EVALUATE ROW("a", COUNTROWS('Sales))`, /table name/],
      ['an unclosed [name]', 'EVALUATE ROW("a", SUM(Sales[Amount))', /\[name\]/],
      ['an unclosed block comment', 'EVALUATE ROW("a", 1) /* never ends', /comment/],
      ['text that is too long', `EVALUATE ROW("a", 1${' + 1'.repeat(1_400)})`, /longer than 4000/],
      ['text one character over 4000', `EVALUATE ROW("a", 1${' + 1'.repeat(995)}) `, /longer than 4000/],
    ])('%s', (_name, dax, reason) => {
      expect(refused(dax)).toMatch(reason);
    });

    it.each([
      ['NUL', '\u0000'],
      ['BEL', '\u0007'],
      ['vertical tab', '\u000b'],
      ['form feed', '\u000c'],
      ['escape', '\u001b'],
      ['DEL', '\u007f'],
      ['a C1 control (NEL)', '\u0085'],
      ['a line separator', '\u2028'],
      ['a paragraph separator', '\u2029'],
      ['a zero-width space', '\u200b'],
      ['a left-to-right override', '\u202e'],
      ['a word joiner', '\u2060'],
      ['a byte order mark', '\ufeff'],
      ['a soft hyphen', '\u00ad'],
      ['a tag character', '\u{e0041}'],
    ])('control and invisible characters: %s', (_name, char) => {
      expect(refused(`EVALUATE ROW("a", 1) ${char}`)).toMatch(/control or invisible/);
      expect(refused(`EVALUATE ROW("a${char}b", 1)`)).toMatch(/control or invisible/);
      expect(classifyQuery(`EVALUATE INFO.VIEW.TABLES() // ${char}`)).toBe('invalid');
    });

    it('does not let a comment hide code behind a line separator', () => {
      expect(refused('EVALUATE ROW("a", 1) // harmless\u2028EVALUATE ROW("b", 2)')).toMatch(/control or invisible/);
    });

    it('refuses metadata queries as probes', () => {
      expect(refused(META_COUNTS)).toMatch(/metadata queries need no plan/);
      expect(refused(META_TABLES)).toMatch(/metadata queries need no plan/);
    });

    it('refuses anything that is not text', () => {
      expect(refused(undefined as unknown as string)).toMatch(/text/);
      expect(refused(null as unknown as string)).toMatch(/text/);
      expect(refused({} as unknown as string)).toMatch(/text/);
    });
  });
});

describe('analyzeDax keys', () => {
  const key = (dax: string) => analyzeDax(dax).key;

  it('are equal for comments, whitespace, spacing around punctuation and letter case', () => {
    const base = key(`EVALUATE ROW("a", SUM(Sales[Amount]))`);
    expect(key(`evaluate   row("A",sum( Sales[Amount] ))`)).toBe(base);
    expect(key(`EVALUATE // c\n ROW( "a" , /* x */ SUM(Sales[Amount]) )`)).toBe(base);
  });

  it('differ when the query differs', () => {
    const base = key(`EVALUATE ROW("a", SUM(Sales[Amount]))`);
    expect(key(`EVALUATE ROW("a", SUM(Sales[Quantity]))`)).not.toBe(base);
    expect(key(`EVALUATE ROW("a", SUM(Sales[Amount]) + 1)`)).not.toBe(base);
    expect(key(`EVALUATE ROW("a", SUM(Sales [Amount]))`)).toBe(base);
    expect(key(`EVALUATE ROW("b", SUM(Sales[Amount]))`)).not.toBe(base);
    expect(key(`EVALUATE ROW("a", SUM(Sales[Amount]))ORDER BY [a]`)).not.toBe(base);
  });

  it('keep whitespace inside names and strings significant', () => {
    expect(key(`EVALUATE ROW("a  b", 1)`)).not.toBe(key(`EVALUATE ROW("a b", 1)`));
    expect(key(`EVALUATE ROW("a", SUM(Sales[A  B]))`)).not.toBe(key(`EVALUATE ROW("a", SUM(Sales[A B]))`));
  });

  it('do not join a spaced minus into a comment', () => {
    expect(key(`EVALUATE ROW("a", 5 - -3)`)).not.toBe(key(`EVALUATE ROW("a", 5--3)`));
  });
});

describe('analyzeDax on arbitrary text', () => {
  const pieces = [
    'EVALUATE', 'evaluate', 'DEFINE', 'ORDER BY', 'START AT', 'VAR', 'RETURN', 'NOT', 'ASC', 'DESC', 'INFO.VIEW.TABLES()', 'INFO.VIEW.COLUMNS',
    'ROW(', 'COUNTROWS(', 'FILTER(', 'CALCULATE(', ')', '(', '{', '}', ',', ';', '"a b"', '"x""y"', "'T 1'", "'It''s'", '[Col]', '[a]]b]',
    '[Name]', '[Total Sales]', '//c\n', '-- c\n', '/*x*/', '/* y\nz */', '1', '1.5', '2e3', '+', '-', '--', '/', '*', '&&', '||', '=', '<>', 'Sales', 'x',
    '"', "'", '[', ']', '/*', '*/', '.', '@p', '#', '\u00a0', '\u00e9', '\u4e2d',
  ];

  it('never throws, and normalization keeps the query the same', () => {
    const uniform = createUniform(7);
    const pick = <T,>(items: T[]) => items[Math.floor(uniform() * items.length)];
    for (let i = 0; i < 3_000; i++) {
      const length = 1 + Math.floor(uniform() * 24);
      const text = Array.from({ length }, () => pick(pieces) + pick(['', ' ', '  ', '\n', '\t'])).join('');
      const analysis = analyzeDax(text);
      expect(['metadata', 'probe', 'invalid']).toContain(analysis.kind);
      expect(analysis.reason === null, text).toBe(analysis.kind !== 'invalid');
      expect(analysis.notMetadata !== null, text).toBe(analysis.kind === 'probe');
      if (analysis.kind === 'invalid') continue;

      const again = analyzeDax(analysis.normalized);
      expect(again.kind, text).toBe(analysis.kind);
      expect(again.key, text).toBe(analysis.key);
      expect(again.normalized, text).toBe(analysis.normalized);
      expect(analysis.normalized, text).toBe(analysis.normalized.trim());
    }
  });

  it('gives one key to a query whatever whitespace and comments sit between its tokens', () => {
    const uniform = createUniform(11);
    const pick = <T,>(items: T[]) => items[Math.floor(uniform() * items.length)];
    const separators = ['', ' ', '\n', '\t', ' /* c */ ', ' // c\n'];
    const base = `EVALUATE ROW("a b", SUM(Sales[Net -- gross]), 'It''s'[x] + 1.5)`;
    const baseKey = analyzeDax(base).key;
    expect(analyzeDax(base).kind).toBe('probe');
    for (let i = 0; i < 200; i++) {
      // The punctuation matched here never sits inside a string, a 'table name' or a [name].
      const spaced = base.replace(/[(),+]/g, (m) => pick(separators) + m + pick(separators));
      expect(analyzeDax(spaced).key, spaced).toBe(baseKey);
    }
  });
});

/* ----------------------------------------------------------------------------------------- *
 * Probe plan
 * ----------------------------------------------------------------------------------------- */

function pattern(id: string, dax: string, tier: QueryTier = 'aggregate', weight = 1) {
  return { id, tier, description: `pattern ${id}`, dax, weight };
}

function request(patch: Partial<ProbePlanRequest> = {}): ProbePlanRequest {
  return {
    modelArtifactId: MODEL_ID,
    modelName: 'Sales model',
    repeats: 2,
    // Equal weights: every pattern runs `repeats` times, which the gate and runner tests rely on.
    patterns: [pattern('agg', TOTAL, 'aggregate', 1), pattern('year', BY_YEAR, 'slice', 1), pattern('share', SHARE, 'ratio', 1)],
    ...patch,
  };
}

function plan(patch: Partial<ProbePlanRequest> = {}): ProbePlan {
  const result = buildProbePlan(request(patch), NOW);
  if (!result.ok) throw new Error(`plan failed: ${result.issues.join('; ')}`);
  return result.plan;
}

/** The warnings other than the one about how far the queries reach, which the small fixture queries always raise. */
const ownWarnings = (p: ProbePlan) => p.warnings.filter((w) => !/^No query names/.test(w));

function issues(patch: Partial<ProbePlanRequest>): string[] {
  const result = buildProbePlan(request(patch), NOW);
  if (result.ok) throw new Error('expected the plan to be refused');
  return result.issues;
}

describe('buildProbePlan', () => {
  it('builds a plan from valid patterns', () => {
    const p = plan();
    expect(p.modelArtifactId).toBe(MODEL_ID);
    expect(p.modelName).toBe('Sales model');
    expect(p.repeats).toBe(2);
    expect(p.totalExecutions).toBe(6);
    expect(p.patterns.map((x) => x.id)).toEqual(['agg', 'year', 'share']);
    expect(p.patterns.map((x) => x.tier)).toEqual(['aggregate', 'slice', 'ratio']);
    expect(p.patterns[2].dax).toBe(SHARE);
    expect(ownWarnings(p)).toEqual([]);
  });

  it('makes an id from the time and a random part', () => {
    const p = plan();
    expect(p.id).toMatch(/^probe-[0-9a-z]+-[0-9a-z]{6}$/);
    expect(p.id.split('-')[1]).toBe(NOW.getTime().toString(36));
    const ids = new Set(Array.from({ length: 30 }, () => plan().id));
    expect(ids.size).toBe(30);
  });

  it('uses the current time when none is given', () => {
    const before = Date.now();
    const result = buildProbePlan(request());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const stamp = parseInt(result.plan.id.split('-')[1], 36);
      expect(stamp).toBeGreaterThanOrEqual(before);
      expect(stamp).toBeLessThanOrEqual(Date.now());
    }
  });

  it('normalizes the weights to sum to 1', () => {
    const p = plan({ patterns: [pattern('agg', TOTAL, 'aggregate', 0.5), pattern('year', BY_YEAR, 'slice', 0.3), pattern('share', SHARE, 'ratio', 0.2)] });
    expect(p.patterns.map((x) => x.weight)).toEqual([0.5, 0.3, 0.2]);
    const skewed = plan({ patterns: [pattern('a', TOTAL, 'aggregate', 0.2), pattern('b', BY_YEAR, 'slice', 0.2)] });
    expect(skewed.patterns.map((x) => x.weight)).toEqual([0.5, 0.5]);
    const sum = plan({ patterns: [pattern('a', TOTAL, 'aggregate', 0.1), pattern('b', BY_YEAR, 'slice', 0.3), pattern('c', SHARE, 'ratio', 0.7)] })
      .patterns.reduce((s, x) => s + x.weight, 0);
    expect(sum).toBeCloseTo(1, 12);
  });

  it('weights every pattern equally when all weights are zero', () => {
    const p = plan({ patterns: [pattern('a', TOTAL, 'aggregate', 0), pattern('b', BY_YEAR, 'slice', 0), pattern('c', SHARE, 'ratio', 0)] });
    for (const x of p.patterns) expect(x.weight).toBeCloseTo(1 / 3, 12);
    expect(p.patterns.reduce((s, x) => s + x.weight, 0)).toBeCloseTo(1, 12);
    expect(p.patterns.map((x) => x.executions)).toEqual([2, 2, 2]);
    expect(ownWarnings(p)).toEqual([]);
  });

  it('counts patterns times repeats, up to 60', () => {
    const many = Array.from({ length: 12 }, (_, i) => pattern(`p${i}`, `EVALUATE ROW("a", ${i + 1})`));
    expect(plan({ patterns: many.slice(0, 3), repeats: 5 }).totalExecutions).toBe(15);
    const max = plan({ patterns: many, repeats: 5 });
    expect(max.totalExecutions).toBe(60);
  });

  it('keeps the DAX as written, trimmed', () => {
    const p = plan({ patterns: [pattern('a', `  ${TOTAL}  // note\n`)] });
    expect(p.patterns[0].dax).toBe(`${TOTAL}  // note`);
  });

  it('trims the model artifact id', () => {
    expect(plan({ modelArtifactId: `  ${MODEL_ID} ` }).modelArtifactId).toBe(MODEL_ID);
  });

  describe('warnings', () => {
    it('flags the directquery tier', () => {
      const p = plan({ patterns: [pattern('a', TOTAL), pattern('dq', BY_YEAR, 'directquery'), pattern('dq2', SHARE, 'directquery')] });
      expect(ownWarnings(p)).toHaveLength(1);
      expect(ownWarnings(p)[0]).toMatch(/"dq", "dq2" in the directquery tier can load the data source/);
      expect(ownWarnings(plan({ patterns: [pattern('dq', TOTAL, 'directquery')] }))[0]).toMatch(/Pattern "dq" in the directquery tier/);
    });

    it('flags many executions above 50', () => {
      const many = Array.from({ length: 16 }, (_, i) => pattern(`p${i}`, `EVALUATE ROW("a", ${i + 1})`));
      expect(ownWarnings(plan({ patterns: many, repeats: 3 }))).toEqual([]);
      const warned = plan({ patterns: [...many, pattern('p16', `EVALUATE ROW("a", 17)`)], repeats: 3 });
      expect(warned.totalExecutions).toBe(51);
      expect(warned.warnings.join(' ')).toMatch(/51 query executions will run \(17 patterns\)/);
    });

    it('does not warn about a plan that runs each pattern once', () => {
      expect(ownWarnings(plan({ repeats: 1 }))).toEqual([]);
    });

    describe('about how far the queries reach', () => {
      const WIDE = `EVALUATE TOPN(100, SUMMARIZECOLUMNS('Date'[Year], Product[Category], Customer[Segment], Sales[Channel], "Sales", [Total Sales]), [Sales], DESC)`;

      it('says so when no query names three tables, and how wide the widest is', () => {
        const p = plan();
        expect(p.warnings).toHaveLength(1);
        expect(p.warnings[0]).toMatch(/^No query names 3 tables or more \(the widest names 2\)\. Questions asked through a data agent often group and filter by several tables/);
      });

      it('is quiet once one query names three tables, whatever its tier', () => {
        expect(plan({ patterns: [pattern('a', TOTAL), pattern('wide', WIDE, 'slice')] }).warnings).toEqual([]);
      });

      it('refuses a multi-dimension pattern that is not wide, so the agent fixes it before the admin is asked', () => {
        const narrow = issues({ patterns: [pattern('wide', WIDE, 'slice'), pattern('deep', BY_YEAR, 'multi-dimension')] });
        expect(narrow).toEqual([expect.stringMatching(/^Pattern "deep" is in the multi-dimension tier but names only 2 tables and 2 columns: .* at least 3 tables and 4 columns\. Rewrite it, or give it another tier\.$/)]);
        // Three tables but too few columns is not wide either.
        const few = issues({ patterns: [pattern('deep', `EVALUATE TOPN(10, SUMMARIZECOLUMNS('Date'[Year], Product[Category], Customer[Segment], "s", [Total Sales]))`, 'multi-dimension')] });
        expect(few[0]).toMatch(/names only 3 tables and 3 columns/);
        // The same query under another tier is fine, and a wide one under this tier is too.
        expect(plan({ patterns: [pattern('deep', BY_YEAR, 'slice')] }).patterns[0].tier).toBe('slice');
        const deep = plan({ patterns: [pattern('a', TOTAL), pattern('deep', WIDE, 'multi-dimension')] });
        expect(deep.warnings).toEqual([]);
        expect(deep.patterns[1].reach).toEqual({ tables: 4, columns: 4 });
      });
    });
  });

  describe('shares the executions out by weight', () => {
    const executionsOf = (weights: number[], repeats = 2) =>
      plan({
        repeats,
        patterns: weights.map((weight, i) => pattern(`p${i}`, `EVALUATE ROW("a", ${i + 1})`, 'aggregate', weight)),
      }).patterns.map((x) => x.executions);

    it('runs a pattern in proportion to its weight, so the average of the executions is the mix the weights describe', () => {
      expect(executionsOf([0.5, 0.3, 0.2])).toEqual([3, 2, 1]);
      expect(executionsOf([0.1, 0.2, 0.15, 0.15, 0.1, 0.3])).toEqual([1, 2, 2, 2, 1, 4]);
      expect(executionsOf([0.2, 0.3, 0.2, 0.15, 0.15])).toEqual([2, 3, 2, 2, 1]);
    });

    it('always runs a pattern once, even a light one, and spends exactly the budget', () => {
      expect(executionsOf([0.9, 0.05, 0.05])).toEqual([4, 1, 1]);
      for (const weights of [[0.9, 0.05, 0.05], [1, 0, 0], [0.34, 0.33, 0.33], [1, 0.2, 0.2, 0.2], [0.01, 0.01, 0.01, 0.97]]) {
        for (const repeats of [1, 2, 3, 5]) {
          const runs = executionsOf(weights, repeats);
          expect(runs.reduce((a, b) => a + b, 0)).toBe(weights.length * repeats);
          expect(Math.min(...runs)).toBeGreaterThanOrEqual(1);
        }
      }
    });

    it('is what the plan approves in total, and equal weights give every pattern the repeats', () => {
      expect(plan().patterns.map((x) => x.executions)).toEqual([2, 2, 2]);
      expect(plan({ patterns: [pattern('a', TOTAL, 'aggregate', 0.5), pattern('b', BY_YEAR, 'slice', 0.5)] }).totalExecutions).toBe(4);
    });
  });

  describe('refuses', () => {
    it('requests that break the contract', () => {
      const result = buildProbePlan({ ...request(), repeats: 6 }, NOW);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.issues[0]).toMatch(/^repeats: /);
      expect(issues({ repeats: 0 })[0]).toMatch(/^repeats: /);
      expect(issues({ patterns: [] })[0]).toMatch(/^patterns: /);
      expect(issues({ patterns: Array.from({ length: 25 }, (_, i) => pattern(`p${i}`, `EVALUATE ROW("a", ${i})`)) })[0]).toMatch(/^patterns: /);
      expect(issues({ patterns: [pattern('a', 'EVALUATE')] }).join(' ')).not.toBe('');
      expect(issues({ modelArtifactId: '' })[0]).toMatch(/^modelArtifactId: /);
      expect(buildProbePlan(null as unknown as ProbePlanRequest, NOW)).toMatchObject({ ok: false });
    });

    it('invalid DAX, naming the pattern', () => {
      const found = issues({ patterns: [pattern('good', TOTAL), pattern('bad', 'EVALUATE ROW("a", 1) EVALUATE ROW("b", 2)')] });
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(/^Pattern "bad": .*more than one EVALUATE/);
    });

    it('metadata queries, which need no plan', () => {
      const found = issues({ patterns: [pattern('meta', META_TABLES)] });
      expect(found[0]).toMatch(/^Pattern "meta": .*metadata queries need no plan/);
    });

    it('duplicate ids, whatever the case', () => {
      expect(issues({ patterns: [pattern('a', TOTAL), pattern('a', BY_YEAR)] })[0]).toMatch(/"a": the id is used more than once/);
      expect(issues({ patterns: [pattern('Agg', TOTAL), pattern('aGG', BY_YEAR)] })[0]).toMatch(/the id is used more than once/);
    });

    it('blank ids', () => {
      expect(issues({ patterns: [pattern('  ', TOTAL)] })[0]).toMatch(/blank/);
    });

    it('the same query twice, even when it is formatted differently', () => {
      const found = issues({ patterns: [pattern('a', TOTAL), pattern('b', `evaluate  row("TOTAL",\n SUM( Sales[Amount] ))  // again`)] });
      expect(found).toEqual([`Pattern "b": same query as pattern "a".`]);
    });

    it('everything at once', () => {
      const found = issues({
        patterns: [pattern('a', 'not a query at all'), pattern('a', META_TABLES), pattern('c', TOTAL), pattern('d', TOTAL)],
      });
      expect(found).toHaveLength(4);
    });
  });
});

describe('planResult', () => {
  it('approves every pattern and execution', () => {
    const p = plan();
    const result = planResult(p, true);
    expect(ProbePlanResultSchema.parse(result)).toEqual(result);
    expect(result).toMatchObject({
      planId: p.id,
      approved: true,
      approvedPatternIds: ['agg', 'year', 'share'],
      approvedExecutions: 6,
    });
    expect(result.detail).toMatch(/Approved 6 query executions \(3 patterns x 2\)/);
  });

  it('approves nothing when the admin declines', () => {
    const result = planResult(plan(), false);
    expect(ProbePlanResultSchema.parse(result)).toEqual(result);
    expect(result).toMatchObject({ approved: false, approvedPatternIds: [], approvedExecutions: 0 });
    expect(result.detail).toMatch(/did not approve/);
  });

  it('takes a custom detail', () => {
    expect(planResult(plan(), false, 'Too expensive for now.').detail).toBe('Too expensive for now.');
    expect(planResult(plan(), true, 'Approved by Alex.').detail).toBe('Approved by Alex.');
  });
});

/* ----------------------------------------------------------------------------------------- *
 * Gate
 * ----------------------------------------------------------------------------------------- */

const args = (daxQueries: unknown, extra: { maxRows?: unknown; artifactId?: unknown } = {}) => ({
  artifactId: 'artifactId' in extra ? extra.artifactId : MODEL_ID,
  daxQueries,
  maxRows: 'maxRows' in extra ? extra.maxRows : 50,
});
const probeIds = (decision: ReturnType<ProbeGate['check']>) => {
  if (!decision.approve || decision.kind !== 'probe') throw new Error(`expected a probe approval, got ${JSON.stringify(decision)}`);
  return decision.patternIds;
};

describe('ProbeGate without a plan', () => {
  const gate = new ProbeGate();

  it('approves metadata reads on any artifact', () => {
    expect(gate.check(args([META_TABLES]))).toEqual({ approve: true, kind: 'metadata' });
    expect(gate.check(args([META_COUNTS, META_TABLES], { maxRows: undefined, artifactId: 'another-model' }))).toEqual({ approve: true, kind: 'metadata' });
    expect(gate.check({ daxQueries: [META_TABLES] })).toEqual({ approve: true, kind: 'metadata' });
    expect(gate.check(args([META_TABLES], { maxRows: 5000 }))).toEqual({ approve: true, kind: 'metadata' });
  });

  it('denies a probe because no plan exists', () => {
    expect(gate.check(args([TOTAL]))).toEqual({ approve: false, reason: 'No probe plan has been approved' });
  });

  it('has nothing left to run', () => {
    expect(gate.remaining()).toBe(0);
    expect(gate.executions()).toEqual([]);
  });

  it('treats a null plan like no plan', () => {
    expect(new ProbeGate(null).check(args([TOTAL]))).toEqual({ approve: false, reason: 'No probe plan has been approved' });
  });
});

describe('ProbeGate arguments', () => {
  const gate = new ProbeGate(plan());

  it.each([
    ['missing daxQueries', { artifactId: MODEL_ID }],
    ['daxQueries as a string', args(TOTAL)],
    ['daxQueries as an object', args({ 0: TOTAL })],
    ['an empty daxQueries', args([])],
    ['five queries', args([META_TABLES, META_TABLES, META_TABLES, META_TABLES, META_TABLES])],
    ['a non-string query', args([TOTAL, 42])],
    ['a null query', args([null])],
    ['a nested array', args([[TOTAL]])],
    ['a sparse array', args(new Array(2))],
    ['a sparse array with a query', args(Object.assign(new Array(2), { 1: META_TABLES }))],
  ])('denies %s', (_name, input) => {
    expect(gate.check(input)).toEqual({ approve: false, reason: 'daxQueries must be 1 to 4 query strings' });
  });

  it('denies arguments that are not an object', () => {
    expect(gate.check(null as never).approve).toBe(false);
    expect(gate.check(undefined as never).approve).toBe(false);
    expect(gate.check('x' as never).approve).toBe(false);
  });

  it('denies an argument the tool does not define', () => {
    const decision = gate.check({ ...args([META_TABLES]), timeoutSeconds: 600 } as never);
    expect(decision).toEqual({ approve: false, reason: expect.stringContaining('Unexpected argument "timeoutSeconds"') });
  });

  it('denies invalid queries and says why', () => {
    expect(gate.check(args(['EVALUATE ROW("a", 1) EVALUATE ROW("b", 2)']))).toEqual({
      approve: false,
      reason: expect.stringMatching(/^Invalid query: .*more than one EVALUATE/),
    });
    expect(gate.check(args([META_TABLES, '']))).toEqual({ approve: false, reason: expect.stringMatching(/^Invalid query: /) });
    expect(gate.check(args([`EVALUATE INFO.VIEW.TABLES()${' '.repeat(MAX_PROBE_DAX_LENGTH)}`])).approve).toBe(false);
  });

  it('accepts up to four queries', () => {
    expect(gate.check(args([META_TABLES, META_COUNTS, META_TABLES, META_COUNTS]))).toEqual({ approve: true, kind: 'metadata' });
  });
});

describe('ProbeGate with an approved plan', () => {
  const fresh = () => new ProbeGate(plan());

  it('still approves metadata reads, on any artifact and without maxRows', () => {
    const gate = fresh();
    expect(gate.check(args([META_TABLES], { maxRows: undefined, artifactId: 'another-model' }))).toEqual({ approve: true, kind: 'metadata' });
    expect(gate.check({ daxQueries: [META_COUNTS] })).toEqual({ approve: true, kind: 'metadata' });
  });

  it('denies a metadata read that sneaks in a measure', () => {
    const gate = fresh();
    const sneaky = `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", [Total Sales])`;
    expect(gate.check(args([sneaky]))).toEqual({ approve: false, reason: 'Not part of the approved probe plan' });
  });

  describe('approves an approved query', () => {
    it.each([
      ['as written', TOTAL],
      ['in lower case', TOTAL.toLowerCase()],
      ['in upper case', TOTAL.toUpperCase()],
      ['with extra whitespace', `EVALUATE\n    ROW("total",\n\n   SUM(Sales[Amount]))   `],
      ['with spacing around punctuation', `EVALUATE ROW( "total" , SUM( Sales[Amount] ) )`],
      ['with a // comment', `EVALUATE ROW("total", SUM(Sales[Amount])) // what is the total?`],
      ['with a -- comment', `-- first\nEVALUATE ROW("total", SUM(Sales[Amount]))`],
      ['with a block comment', `EVALUATE /* total */ ROW("total", SUM(Sales[Amount]))`],
      ['with Windows line endings and tabs', `EVALUATE\r\n\tROW("total",\r\n\t\tSUM(Sales[Amount]))`],
    ])('%s', (_name, dax) => {
      expect(probeIds(fresh().check(args([dax])))).toEqual(['agg']);
    });

    it('with whitespace and comments in the multi-line pattern', () => {
      const dax = `/* share of sales */\nDEFINE MEASURE Sales[Share] = DIVIDE(SUM(Sales[Amount]),\n CALCULATE(SUM(Sales[Amount]), ALL(Sales)))\nEVALUATE SUMMARIZECOLUMNS(Product[Category], "share", [Share])`;
      expect(probeIds(fresh().check(args([dax])))).toEqual(['share']);
    });

    it('on the same artifact written with another case or spaces', () => {
      expect(probeIds(fresh().check(args([TOTAL], { artifactId: MODEL_ID.toUpperCase() })))).toEqual(['agg']);
      expect(probeIds(fresh().check(args([TOTAL], { artifactId: `  ${MODEL_ID} ` })))).toEqual(['agg']);
    });

    it('returns one pattern id per query, in order', () => {
      expect(probeIds(fresh().check(args([BY_YEAR, TOTAL, SHARE])))).toEqual(['year', 'agg', 'share']);
      expect(probeIds(fresh().check(args([TOTAL, TOTAL])))).toEqual(['agg', 'agg']);
    });

    it('with maxRows from 1 to 100', () => {
      for (const maxRows of [1, 50, 99, 100]) expect(fresh().check(args([TOTAL], { maxRows })).approve).toBe(true);
    });
  });

  describe('denies', () => {
    const NOT_IN_PLAN = 'Not part of the approved probe plan';

    it.each([
      ['another measure', `EVALUATE ROW("total", SUM(Sales[Quantity]))`],
      ['an extra term', `EVALUATE ROW("total", SUM(Sales[Amount]) + 1)`],
      ['another alias', `EVALUATE ROW("sum", SUM(Sales[Amount]))`],
      ['an added filter', `EVALUATE CALCULATETABLE(ROW("total", SUM(Sales[Amount])), Sales[Region] = "EU")`],
      ['an extra ORDER BY', `EVALUATE ROW("total", SUM(Sales[Amount])) ORDER BY [total]`],
      ['a missing ORDER BY', `EVALUATE SUMMARIZECOLUMNS('Date'[Year], "sales", SUM(Sales[Amount]))`],
      ['whitespace inside a bracket name', `EVALUATE ROW("total", SUM(Sales[Am ount]))`],
      ['whitespace inside a string', `EVALUATE ROW("to tal", SUM(Sales[Amount]))`],
      ['a comment that hides a changed term', `EVALUATE ROW("total", /* SUM(Sales[Amount]) */ SUM(Sales[Quantity]))`],
      ['a prefix', `DEFINE VAR x = 1 ${TOTAL}`],
      ['a different table', `EVALUATE ROW("total", SUM(Orders[Amount]))`],
      ['a minus spaced differently', `EVALUATE ROW("total", SUM(Sales[Amount]) - -1)`],
    ])('%s', (_name, dax) => {
      expect(fresh().check(args([dax]))).toEqual({ approve: false, reason: NOT_IN_PLAN });
    });

    it.each([
      ['a second statement appended', `${TOTAL} EVALUATE ROW("x", 1)`],
      ['a query that is only the beginning', `EVALUATE ROW("total",`],
      ['an empty query', ''],
    ])('%s, as an invalid query', (_name, dax) => {
      expect(fresh().check(args([dax]))).toEqual({ approve: false, reason: expect.stringMatching(/^Invalid query: /) });
    });

    it('a query next to approved ones', () => {
      expect(fresh().check(args([TOTAL, `EVALUATE ROW("other", 1)`]))).toEqual({ approve: false, reason: NOT_IN_PLAN });
    });

    it('a mix of metadata and probe queries', () => {
      expect(fresh().check(args([TOTAL, META_TABLES]))).toEqual({
        approve: false,
        reason: 'Mixed metadata and probe queries: send them separately',
      });
      expect(new ProbeGate().check(args([META_TABLES, TOTAL]))).toEqual({
        approve: false,
        reason: 'Mixed metadata and probe queries: send them separately',
      });
    });

    it('another semantic model', () => {
      for (const artifactId of ['another-model', '', undefined, null, 42, { id: MODEL_ID }]) {
        expect(fresh().check(args([TOTAL], { artifactId }))).toEqual({ approve: false, reason: 'Different semantic model' });
      }
    });

    it.each([
      ['missing', undefined],
      ['null', null],
      ['above 100', 101],
      ['far above 100', 100_000],
      ['zero', 0],
      ['negative', -5],
      ['not a whole number', 50.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['a string', '50'],
      ['a boolean', true],
    ])('maxRows that is %s', (_name, maxRows) => {
      expect(fresh().check(args([TOTAL], { maxRows }))).toEqual({ approve: false, reason: 'Set maxRows to 100 or less' });
    });

    it('a missing maxRows key', () => {
      expect(fresh().check({ artifactId: MODEL_ID, daxQueries: [TOTAL] })).toEqual({ approve: false, reason: 'Set maxRows to 100 or less' });
    });
  });

  it('checks plan, model, membership, budget and maxRows in that order', () => {
    const gate = fresh();
    const notInPlan = `EVALUATE ROW("other", 1)`;
    const noMaxRows = { maxRows: undefined };
    expect(gate.check(args([notInPlan], { ...noMaxRows, artifactId: 'other-model' }))).toEqual({
      approve: false,
      reason: 'Different semantic model',
    });
    expect(gate.check(args([notInPlan], noMaxRows))).toEqual({ approve: false, reason: 'Not part of the approved probe plan' });
    gate.record(['agg', 'agg'], NOW);
    expect(gate.check(args([TOTAL], noMaxRows))).toEqual({ approve: false, reason: 'Probe budget used up' });
    expect(gate.check(args([TOTAL], { maxRows: 500 }))).toEqual({ approve: false, reason: 'Probe budget used up' });
    expect(gate.check(args([BY_YEAR], noMaxRows))).toEqual({ approve: false, reason: 'Set maxRows to 100 or less' });
  });

  describe('budget', () => {
    it('allows each pattern as many times as the plan repeats it', () => {
      const gate = fresh();
      for (let i = 0; i < 2; i++) {
        expect(probeIds(gate.check(args([TOTAL])))).toEqual(['agg']);
        gate.record(['agg'], NOW);
      }
      expect(gate.check(args([TOTAL]))).toEqual({ approve: false, reason: 'Probe budget used up' });
      expect(probeIds(gate.check(args([BY_YEAR])))).toEqual(['year']);
    });

    it('counts a pattern repeated in one call', () => {
      const gate = fresh();
      gate.record(['agg'], NOW);
      expect(gate.check(args([TOTAL, TOTAL]))).toEqual({ approve: false, reason: 'Probe budget used up' });
      expect(probeIds(gate.check(args([TOTAL, BY_YEAR])))).toEqual(['agg', 'year']);
    });

    it('does not use budget on check alone', () => {
      const gate = fresh();
      for (let i = 0; i < 10; i++) expect(gate.check(args([TOTAL])).approve).toBe(true);
      expect(gate.remaining()).toBe(6);
    });

    it('is shared in the total, one pattern at a time', () => {
      const gate = fresh();
      for (const id of ['agg', 'agg', 'year', 'year', 'share', 'share']) gate.record([id], NOW);
      expect(gate.remaining()).toBe(0);
      for (const dax of [TOTAL, BY_YEAR, SHARE]) {
        expect(gate.check(args([dax]))).toEqual({ approve: false, reason: 'Probe budget used up' });
      }
    });

    it('uses the total of a plan that allows fewer executions than patterns x repeats', () => {
      const p = { ...plan(), totalExecutions: 3 };
      const gate = new ProbeGate(p);
      gate.record(['agg', 'year'], NOW);
      expect(gate.remaining()).toBe(1);
      expect(gate.check(args([TOTAL, BY_YEAR]))).toEqual({ approve: false, reason: 'Probe budget used up' });
      expect(probeIds(gate.check(args([SHARE])))).toEqual(['share']);
    });
  });

  describe('record, complete and executions', () => {
    it('stores one open execution per query with its tier', () => {
      const gate = fresh();
      gate.record(['agg', 'year'], new Date('2026-11-13T18:05:00.000Z'));
      expect(gate.executions()).toEqual([
        { patternId: 'agg', tier: 'aggregate', startedAt: '2026-11-13T18:05:00.000Z', endedAt: null, ok: null },
        { patternId: 'year', tier: 'slice', startedAt: '2026-11-13T18:05:00.000Z', endedAt: null, ok: null },
      ]);
      expect(gate.remaining()).toBe(4);
    });

    it('completes the oldest open execution of each pattern', () => {
      const gate = fresh();
      gate.record(['agg'], new Date('2026-11-13T18:05:00.000Z'));
      gate.record(['agg', 'year'], new Date('2026-11-13T18:06:00.000Z'));
      gate.complete(['agg'], new Date('2026-11-13T18:05:20.000Z'), true);
      expect(gate.executions().map((e) => [e.patternId, e.startedAt.slice(14, 19), e.endedAt?.slice(14, 19) ?? null, e.ok])).toEqual([
        ['agg', '05:00', '05:20', true],
        ['agg', '06:00', null, null],
        ['year', '06:00', null, null],
      ]);
      gate.complete(['agg', 'year'], new Date('2026-11-13T18:06:30.000Z'), false);
      expect(gate.executions().map((e) => [e.endedAt?.slice(14, 19), e.ok])).toEqual([
        ['05:20', true],
        ['06:30', false],
        ['06:30', false],
      ]);
    });

    it('completes a pattern that ran twice in one call twice', () => {
      const gate = fresh();
      gate.record(['agg', 'agg'], NOW);
      gate.complete(['agg', 'agg'], new Date(NOW.getTime() + 5_000), true);
      expect(gate.executions().every((e) => e.endedAt !== null && e.ok === true)).toBe(true);
    });

    it('keeps a failed query in the budget', () => {
      const gate = fresh();
      gate.record(['agg'], NOW);
      gate.complete(['agg'], new Date(NOW.getTime() + 1_000), false);
      expect(gate.remaining()).toBe(5);
      gate.record(['agg'], NOW);
      expect(gate.check(args([TOTAL]))).toEqual({ approve: false, reason: 'Probe budget used up' });
    });

    it('ignores completions with nothing open, and unknown patterns', () => {
      const gate = fresh();
      gate.complete(['agg'], NOW, true);
      gate.record(['unknown'], NOW);
      gate.complete(['unknown'], NOW, true);
      expect(gate.executions()).toEqual([]);
      expect(gate.remaining()).toBe(6);
    });

    it('stores an execution that ran beyond the budget, and reports no budget left', () => {
      const gate = fresh();
      gate.record(['agg', 'agg', 'agg'], NOW);
      expect(gate.executions()).toHaveLength(3);
      expect(gate.remaining()).toBe(3);
      gate.record(['year', 'year', 'share', 'share', 'share'], NOW);
      expect(gate.remaining()).toBe(0);
    });

    it('never ends before it started', () => {
      const gate = fresh();
      gate.record(['agg'], new Date('2026-11-13T18:05:00.000Z'));
      gate.complete(['agg'], new Date('2026-11-13T18:04:00.000Z'), true);
      expect(gate.executions()[0].endedAt).toBe('2026-11-13T18:05:00.000Z');
    });

    it('falls back to the current time for an invalid date', () => {
      const gate = fresh();
      const before = Date.now();
      gate.record(['agg'], new Date(Number.NaN));
      gate.complete(['agg'], new Date(Number.NaN), true);
      const [e] = gate.executions();
      expect(Date.parse(e.startedAt)).toBeGreaterThanOrEqual(before);
      expect(e.endedAt).not.toBeNull();
    });

    it('returns copies, so callers cannot rewrite the history', () => {
      const gate = fresh();
      gate.record(['agg'], NOW);
      const copy = gate.executions();
      copy[0].ok = true;
      copy.pop();
      expect(gate.executions()).toHaveLength(1);
      expect(gate.executions()[0].ok).toBeNull();
    });

    it('records nothing without a plan', () => {
      const gate = new ProbeGate();
      gate.record(['agg'], NOW);
      expect(gate.executions()).toEqual([]);
    });
  });

  describe('setPlan', () => {
    it('starts approving after the admin approves a plan', () => {
      const gate = new ProbeGate();
      expect(gate.check(args([TOTAL])).approve).toBe(false);
      gate.setPlan(plan());
      expect(probeIds(gate.check(args([TOTAL])))).toEqual(['agg']);
    });

    it('starts a new history for a new plan', () => {
      const gate = fresh();
      gate.record(['agg', 'agg'], NOW);
      expect(gate.check(args([TOTAL])).approve).toBe(false);
      gate.setPlan(plan());
      expect(gate.executions()).toEqual([]);
      expect(gate.remaining()).toBe(6);
      expect(gate.check(args([TOTAL])).approve).toBe(true);
    });

    it('keeps the history when the same plan is approved again', () => {
      const p = plan();
      const gate = new ProbeGate(p);
      gate.record(['agg', 'agg'], NOW);
      gate.setPlan(p);
      expect(gate.executions()).toHaveLength(2);
      expect(gate.check(args([TOTAL]))).toEqual({ approve: false, reason: 'Probe budget used up' });
    });

    it('does not follow later changes of the plan object it was given', () => {
      const p = plan();
      const gate = new ProbeGate(p);
      p.patterns[0].dax = `EVALUATE ROW("hacked", 1)`;
      p.modelArtifactId = 'another';
      expect(probeIds(gate.check(args([TOTAL])))).toEqual(['agg']);
    });

    it('never matches a pattern whose DAX is not valid', () => {
      const p = plan();
      p.patterns[0].dax = 'EVALUATE ROW("a", 1) EVALUATE ROW("b", 2)';
      const gate = new ProbeGate(p);
      expect(gate.check(args([p.patterns[0].dax])).approve).toBe(false);
      expect(gate.check(args([`EVALUATE ROW("a", 1)`])).approve).toBe(false);
    });

    it('matches the first pattern when two have the same query', () => {
      const p = plan();
      p.patterns[1].dax = p.patterns[0].dax;
      expect(probeIds(new ProbeGate(p).check(args([TOTAL])))).toEqual(['agg']);
    });
  });
});

describe('ProbeGate and a plan that is a structural view', () => {
  it('accepts a plain object with the plan fields', () => {
    const view = JSON.parse(JSON.stringify(plan())) as ProbePlan;
    const gate = new ProbeGate();
    gate.setPlan(view);
    expect(probeIds(gate.check(args([BY_YEAR])))).toEqual(['year']);
  });
});
