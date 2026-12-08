import { describe, expect, it } from 'vitest';

import { MAX_METADATA_QUERY_LENGTH, daxMetadataProblem, isMetadataOnlyDax } from '@rayfin-app/shared';

// The queries the app sends itself, in the shapes it sends them. The frontend has a spec that runs the real ones (made by
// its own code) through the same check, so that a change of the app cannot go past this list unseen.
const COUNTS =
  'EVALUATE ROW("relationships", COUNTROWS(INFO.VIEW.RELATIONSHIPS()), "manyToMany", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), [FromCardinality] = "Many" && [ToCardinality] = "Many")), 0), "inactive", COALESCE(COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), NOT [IsActive])), 0))';
const NAME = 'EVALUATE ROW("tables", COUNTROWS(INFO.VIEW.TABLES()))';
const MODES = 'EVALUATE SELECTCOLUMNS(FILTER(INFO.VIEW.TABLES(), [Name] IN {"Sales", "Date"}), "name", [Name], "mode", [StorageMode])';
const ROW_COUNTS = `EVALUATE ROW("t0", IFERROR(COALESCE(COUNTROWS('Sales'), 0), -1), "t1", IFERROR(COALESCE(COUNTROWS('O''Brien [2]'), 0), -1))`;
const LOGIC = [
  'DEFINE VAR m = ADDCOLUMNS(FILTER(INFO.VIEW.MEASURES(), NOT ISBLANK([Expression])), "x", UPPER(SUBSTITUTE(SUBSTITUTE([Expression], " ", ""), UNICHAR(9), "")))',
  'EVALUATE ROW("readableMeasures", COALESCE(COUNTROWS(m), 0),',
  '"nested", COALESCE(COUNTROWS(FILTER(m, LEN([x]) - LEN(SUBSTITUTE([x], "CALCULATE(", "")) >= 2 * LEN("CALCULATE("))), 0),',
  '"time", COALESCE(COUNTROWS(FILTER(m, SUMX({"DATESYTD("}, IF(CONTAINSSTRING([x], [Value]), 1, 0)) > 0 && (CONTAINSSTRING([x], "IF(") || CONTAINSSTRING([x], "SWITCH(")))), 0),',
  '"iterators", COALESCE(COUNTROWS(FILTER(m, SUMX({"SUMX("}, VAR f = [Value] RETURN SUMX({"SALES", "\'SALES\'"}, VAR t = [Value] RETURN IF(CONTAINSSTRING([x], f & t & ","), 1, 0))) > 0)), 0))',
].join(' ');

const problem = (dax: unknown) => daxMetadataProblem(dax);

describe('the queries the app sends itself', () => {
  it.each([
    ['counts of the views', COUNTS],
    ['the name lookup', NAME],
    ['the storage modes of the tables it names', MODES],
    ['the row counts of tables', ROW_COUNTS],
    ['the measure logic counts', LOGIC],
  ])('are metadata reads: %s', (_name, query) => {
    expect(problem(query)).toBeNull();
    expect(isMetadataOnlyDax(query)).toBe(true);
  });

  it('are the same query with other letter case, spacing and comments', () => {
    const lower = NAME.toLowerCase();
    const spaced = NAME.replace(/\(/g, ' ( ').replace(/,/g, ' ,\n\t');
    const commented = `// the name of the model\nEVALUATE /* one row */ ROW("tables", COUNTROWS(INFO.VIEW.TABLES())) -- done`;
    for (const query of [lower, spaced, commented, `\r\n  ${NAME}  \r\n`, NAME.replace('INFO.VIEW.TABLES', 'Info.View.Tables')]) {
      expect(problem(query), query).toBeNull();
    }
    expect(problem(MODES.replace('IN {', 'in {').replace('SELECTCOLUMNS', 'selectcolumns'))).toBeNull();
  });

  it('keep any text a table name can hold, in a text or in a quoted name, whatever it looks like', () => {
    const names = ['Say "hi" // -- /* INFO.VIEW.TABLES()', "Bob's [2] (c)", 'EVALUATE ROW("x", 1)', 'Café ☕', '"; DROP', "'; ]"];
    const inList = `EVALUATE SELECTCOLUMNS(FILTER(INFO.VIEW.TABLES(), [Name] IN {${names.map((name) => `"${name.replace(/"/g, '""')}"`).join(', ')}}), "name", [Name], "mode", [StorageMode])`;
    const counted = `EVALUATE ROW(${names.map((name, index) => `"t${index}", IFERROR(COALESCE(COUNTROWS('${name.replace(/'/g, "''")}'), 0), -1)`).join(', ')})`;
    expect(problem(inList)).toBeNull();
    expect(problem(counted)).toBeNull();
  });
});

describe('a query that reads the data', () => {
  it.each([
    ['a table', "EVALUATE 'Sales'", /EVALUATE ROW|ROW\(\.\.\.\)/],
    ['a table without quotes', 'EVALUATE Sales', /ROW\(\.\.\.\)/],
    ['the top rows of a table', "EVALUATE TOPN(100, 'Sales')", /ROW\(\.\.\.\)/],
    ['a summary of a table', "EVALUATE SUMMARIZECOLUMNS('Date'[Year], \"Sales\", SUM('Sales'[Amount]))", /ROW\(\.\.\.\)/],
    ['a sum next to a count of a view', `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()), "b", SUM('Sales'[Amount]))`, /calls SUM/],
    ['a measure', 'EVALUATE ROW("a", [Total Sales])', /\[Total Sales\]/],
    ['a measure that has the name of a column', 'EVALUATE ROW("a", [Value])', /\[Value\]/],
    ['a measure that has the name of a column, in a function that is not about rows', 'EVALUATE ROW("a", COALESCE([Value], 0))', /not read from the rows/],
    ['a measure in a filter of a view', 'EVALUATE ROW("a", COUNTROWS(FILTER(INFO.VIEW.TABLES(), [Total Sales] > 0)))', /\[Total Sales\]/],
    ['a column of a table', `EVALUATE ROW("a", COUNTROWS(FILTER(INFO.VIEW.TABLES(), Sales[Amount] > 0)))`, /Sales/],
    ['a quoted column of a table', `EVALUATE ROW("a", COUNTROWS(FILTER(INFO.VIEW.TABLES(), 'Sales'[Amount] > 0)))`, /table 'Sales'/],
    ['a table that is filtered before it is counted', `EVALUATE ROW("a", COUNTROWS(FILTER('Sales', [Type] = "x")))`, /table 'Sales'/],
    ['a table that is iterated', `EVALUATE ROW("a", SUMX('Sales', 1))`, /table 'Sales'/],
    ['a count of a column of a table', `EVALUATE ROW("a", COUNTROWS('Sales'[Amount]))`, /table 'Sales'/],
    ['a count of a table without quotes', 'EVALUATE ROW("a", COUNTROWS(Sales))', /Sales/],
    ['the distinct values of a column', `EVALUATE ROW("a", COUNTROWS(VALUES('Sales'[Customer])))`, /calls VALUES/],
    ['a number made from a value', `EVALUATE ROW("a", VALUE(MAXX('Sales', 'Sales'[Customer])))`, /calls VALUE/],
    ['a measure defined in the query', `DEFINE MEASURE 'Sales'[x] = SUM('Sales'[Amount]) EVALUATE ROW("a", [x])`, /DEFINE VAR/],
    ['a table defined in the query', `DEFINE TABLE T = 'Sales' EVALUATE ROW("a", COUNTROWS(T))`, /DEFINE VAR/],
    ['a variable that holds a table', `DEFINE VAR m = TOPN(5, 'Sales') EVALUATE ROW("a", COUNTROWS(m))`, /calls TOPN/],
    ['a second definition', `DEFINE VAR a = ADDCOLUMNS(INFO.VIEW.TABLES(), "x", 1) VAR b = 2 EVALUATE ROW("c", COUNTROWS(a))`, /VAR outside a function/],
    ['a variable in the value of a column', `EVALUATE ROW("a", VAR a = 1 RETURN a)`, /VAR outside a function/],
  ])('is refused: %s', (_name, query, why) => {
    expect(isMetadataOnlyDax(query)).toBe(false);
    expect(problem(query)).toMatch(why);
  });
});

describe('a query that reads more of the model than the app does', () => {
  it.each([
    ['the rows of a view', 'EVALUATE INFO.VIEW.MEASURES()', /ROW\(\.\.\.\)/],
    ['the expressions of the measures', 'EVALUATE SELECTCOLUMNS(INFO.VIEW.MEASURES(), "e", [Expression])', /storage mode query/],
    ['the expressions of the measures, in the shape of the storage modes', 'EVALUATE SELECTCOLUMNS(FILTER(INFO.VIEW.TABLES(), [Name] IN {"a"}), "name", [Name], "mode", [Expression])', /storage mode query/],
    ['the storage modes of all the tables', 'EVALUATE SELECTCOLUMNS(INFO.VIEW.TABLES(), "name", [Name], "mode", [StorageMode])', /storage mode query/],
    ['the storage modes with nothing to look for', 'EVALUATE SELECTCOLUMNS(FILTER(INFO.VIEW.TABLES(), [Name] IN {}), "name", [Name], "mode", [StorageMode])', /storage mode query/],
    ['an INFO function that is not a view', 'EVALUATE ROW("a", COUNTROWS(INFO.TABLES()))', /calls INFO\.TABLES/],
    ['the members of the roles', 'EVALUATE ROW("a", COUNTROWS(INFO.ROLEMEMBERSHIPS()))', /calls INFO\.ROLEMEMBERSHIPS/],
    ['the data sources', 'EVALUATE ROW("a", COUNTROWS(INFO.DATASOURCES()))', /calls INFO\.DATASOURCES/],
    ['a view with an argument', 'EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES(1)))', /takes no argument/],
    ['a view that is not one of the four', 'EVALUATE ROW("a", COUNTROWS(INFO.VIEW.PARTITIONS()))', /calls INFO\.VIEW\.PARTITIONS/],
    ['a column the app does not read', 'EVALUATE ROW("a", COUNTROWS(FILTER(INFO.VIEW.TABLES(), [Description] = "x")))', /\[Description\]/],
    ['an operator the app does not use', 'EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()) + 1)', /operator \+/],
    ['a list test in a value', 'EVALUATE ROW("a", COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [Type] IN {"a"})))', /refers to IN/],
    ['a comparison the app does not use', 'EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()) < 1)', /operator </],
    ['a sort', 'EVALUATE ROW("a", 1) ORDER BY [a]', /ROW\(\.\.\.\)/],
    ['a second statement', 'EVALUATE ROW("a", 1) EVALUATE ROW("b", 2)', /ROW\(\.\.\.\)/],
    ['a value without a name', 'EVALUATE ROW(1)', /text and a value/],
    ['a name that is not a text', 'EVALUATE ROW(a, 1)', /name as a text/],
    ['a column with no value', 'EVALUATE ROW("a", )', /empty value/],
    ['no statement', 'ROW("a", 1)', /EVALUATE/],
    ['nothing', '', /empty/],
    ['only a comment', '// EVALUATE ROW("a", 1)', /EVALUATE/],
    ['parentheses that do not close', 'EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES())', /balanced/],
    ['parentheses that close too soon', 'EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()))) (', /balanced/],
    ['a comment that does not end', 'EVALUATE ROW("a", 1) /* x', /comment/],
    ['a text that does not end', 'EVALUATE ROW("a, 1)', /string/],
  ])('is refused: %s', (_name, query, why) => {
    expect(isMetadataOnlyDax(query)).toBe(false);
    expect(problem(query)).toMatch(why);
  });

  it('is refused when it is not text, or too long', () => {
    for (const value of [undefined, null, 5, {}, ['EVALUATE ROW("a", 1)']]) expect(isMetadataOnlyDax(value)).toBe(false);
    const long = `EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES()))${' '.repeat(MAX_METADATA_QUERY_LENGTH)}`;
    expect(problem(long)).toMatch(/longer than/);
    expect(problem(NAME.padEnd(MAX_METADATA_QUERY_LENGTH, ' '))).toBeNull();
  });
});

describe('a query that hides what it reads', () => {
  it('is not made a metadata read by a comment or a text that names a view', () => {
    for (const query of [
      "EVALUATE TOPN(5, 'Sales') // INFO.VIEW.TABLES()",
      "/* EVALUATE ROW(\"tables\", COUNTROWS(INFO.VIEW.TABLES())) */ EVALUATE TOPN(5, 'Sales')",
      "EVALUATE TOPN(5, 'Sales', \"INFO.VIEW.TABLES()\")",
      'EVALUATE ROW("INFO.VIEW.TABLES()", SUM(Sales[Amount]))',
      `EVALUATE ROW("a", SUM(Sales[Amount])) -- ROW("tables", COUNTROWS(INFO.VIEW.TABLES()))`,
      'EVALUATE ROW("a", 1)\n// ROW(\nEVALUATE TOPN(5, \'Sales\')',
    ]) {
      expect(isMetadataOnlyDax(query), query).toBe(false);
    }
  });

  it('does not lose code to a comment: what a comment would hide from the check is not run either', () => {
    // The text after `--` or `//` ends at the line, and a block comment at the first `*/`.
    expect(problem(`EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES())) // , "b", SUM('Sales'[Amount])`)).toBeNull();
    expect(problem(`EVALUATE ROW("a", COUNTROWS(INFO.VIEW.TABLES())/*, "b", 1*/, "c", SUM('Sales'[Amount]))`)).toMatch(/calls SUM/);
    expect(problem(`EVALUATE ROW("a", 1 /* a */ /* b */) SUM('Sales'[Amount])`)).toMatch(/ROW\(\.\.\.\)/);
    expect(problem('EVALUATE ROW("a", 1)\r-- x\rEVALUATE TOPN(5, \'Sales\')')).toMatch(/ROW\(\.\.\.\)/);
  });

  it('is refused with a letter that only looks like the ASCII one, because JavaScript folds some of them', () => {
    for (const query of [
      NAME.replace('INFO', '\u0131NFO'),
      NAME.replace('COUNTROWS', 'COUNTROW\u017f'),
      NAME.replace('ROW', 'R\u00d6W'),
      NAME.replace('INFO.VIEW', '\uff29NFO.VIEW'),
      LOGIC.replace('[Value]', '[V\u00e4lue]'),
      MODES.replace('[StorageMode]', '[\u017ftorageMode]'),
      MODES.replace('SELECTCOLUMNS', '\u017fELECTCOLUMNS'),
    ]) {
      expect(isMetadataOnlyDax(query), query).toBe(false);
    }
  });

  it('is refused with a control character or an invisible one anywhere, even in a text', () => {
    for (const mark of ['\u0000', '\u0007', '\u000b', '\u200b', '\u200e', '\u2028', '\u2029', '\u202e', '\u2066', '\ufeff', '\u0085', '\u00ad', '\u180e']) {
      expect(problem(NAME.replace('"tables"', `"ta${mark}bles"`)), JSON.stringify(mark)).toMatch(/control or invisible/);
      expect(problem(`${mark}${NAME}`), JSON.stringify(mark)).toMatch(/control or invisible/);
    }
  });

  it('does not take a variable for its own definition: it names the table until the definition ends', () => {
    for (const query of [
      `DEFINE VAR Sales = COUNTROWS(Sales) EVALUATE ROW("a", Sales)`,
      `DEFINE VAR m = ADDCOLUMNS(FILTER(Sales, [Type] = "x"), "x", 1) EVALUATE ROW("a", COUNTROWS(m))`,
      `EVALUATE ROW("a", SUMX({"x"}, VAR Sales = COUNTROWS(Sales) RETURN Sales))`,
      `EVALUATE ROW("a", SUMX({"x"}, VAR a = 1 RETURN COUNTROWS(a)), "b", COUNTROWS(a))`,
    ]) {
      expect(isMetadataOnlyDax(query), query).toBe(false);
    }
  });

  it('knows a variable after its definition, inside the group that declares it and the groups inside', () => {
    expect(problem(`EVALUATE ROW("a", SUMX({"x"}, VAR a = [Value] VAR b = a RETURN IF(a = b, 1, 0)))`)).toBeNull();
    expect(problem(`EVALUATE ROW("a", SUMX({"x"}, VAR a = [Value] RETURN IF(a = a, 1, 0)), "b", SUMX({"y"}, VAR a = [Value] RETURN a))`)).toBeNull();
  });

  it('keeps a column of a view to the groups that go through its rows, and to the ones that follow a comma or an operator', () => {
    expect(problem('EVALUATE ROW("a", COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [Type] = "x")))')).toBeNull();
    expect(problem('EVALUATE ROW("a", COALESCE([Type], 0))')).toMatch(/not read from the rows/);
    expect(problem('EVALUATE ROW("a", [Type])')).toMatch(/reference to something in the model/);
    expect(problem('EVALUATE ROW("a", COUNTROWS(INFO.VIEW.COLUMNS()) [Type])')).toMatch(/reference to something in the model/);
    expect(problem('EVALUATE ROW("a", COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), Sales [Type] = "x")))')).toMatch(/Sales/);
    expect(problem('EVALUATE ROW("a", COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), "x" [Type])))')).toMatch(/reference to something in the model/);
  });
});

describe('a column that is read from a table that does not have it', () => {
  // A bare [name] in the rows of a table with no column of that name is read as a measure of the model, and a measure is data.
  const NOT_THERE = /is not a column of a table whose rows it is read from/;
  const withMeasures = (body: string) =>
    `DEFINE VAR m = ADDCOLUMNS(FILTER(INFO.VIEW.MEASURES(), NOT ISBLANK([Expression])), "x", UPPER([Expression])) EVALUATE ROW("a", ${body})`;

  it.each([
    ['x over a list', 'EVALUATE ROW("v", SUMX({1}, [x]))'],
    ['Value over a ROW', 'EVALUATE ROW("v", SUMX(ROW("a", 1), [Value]))'],
    ['Type over a list', 'EVALUATE ROW("v", SUMX({1}, [Type]))'],
    ['Expression over a list', 'EVALUATE ROW("v", SUMX({1}, [Expression]))'],
    ['IsActive over a list', 'EVALUATE ROW("v", SUMX({1}, [IsActive]))'],
    ['StorageMode over a ROW', 'EVALUATE ROW("v", SUMX(ROW("a", 1), [StorageMode]))'],
    ['Type over a list that is filtered', 'EVALUATE ROW("v", SUMX(FILTER({1}, [Value] = 1), [Type]))'],
    ['Value over a list of pairs, which has the columns Value1 and Value2', 'EVALUATE ROW("v", SUMX({(1, 2)}, [Value]))'],
    ['Value over a list that is not of texts and numbers', 'EVALUATE ROW("v", SUMX({COUNTROWS(INFO.VIEW.TABLES())}, [Value]))'],
    ['Value over an empty list', 'EVALUATE ROW("v", SUMX({}, [Value]))'],
    ['a column of another view: Type of the tables', 'EVALUATE ROW("v", COUNTROWS(FILTER(INFO.VIEW.TABLES(), [Type] = "x")))'],
    ['a column of another view: StorageMode of the columns', 'EVALUATE ROW("v", COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [StorageMode] = "x")))'],
    ['a column of another view: IsActive of the tables', 'EVALUATE ROW("v", COUNTROWS(FILTER(INFO.VIEW.TABLES(), [IsActive])))'],
    ['a column of another view: Expression of the relationships', 'EVALUATE ROW("v", COUNTROWS(FILTER(INFO.VIEW.RELATIONSHIPS(), [Expression] = "x")))'],
    ['x when nothing adds it', 'EVALUATE ROW("v", COUNTROWS(FILTER(INFO.VIEW.MEASURES(), [x] = "a")))'],
    ['x in the ADDCOLUMNS that adds it, which its own arguments do not see', 'EVALUATE ROW("v", COUNTROWS(ADDCOLUMNS(INFO.VIEW.MEASURES(), "x", 1, "y", [x])))'],
    ['x added with the letters of another width', 'EVALUATE ROW("v", COUNTROWS(FILTER(ADDCOLUMNS(INFO.VIEW.MEASURES(), "\uff58", 1), [x] = 1)))'],
    ['a name in the first argument, which is read where the function stands and not in its rows', 'EVALUATE ROW("v", SUMX(IF([Value] = 1, {1}, {2}), [Value]))'],
    ['a name in the first argument of a function inside the rows of another table', 'EVALUATE ROW("v", COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), SUMX(IF([x] = 1, {1}, {2}), [Value]) > 0)))'],
    ['a table that a variable of a function holds, whose columns the check does not know', `EVALUATE ROW("v", SUMX({"a"}, VAR t = INFO.VIEW.TABLES() RETURN COUNTROWS(FILTER(t, [StorageMode] = "x"))))`],
    ['a variable that holds a table without the column', withMeasures('COUNTROWS(FILTER(m, [Type] = "x"))')],
    ['a variable that holds a value', 'DEFINE VAR m = COUNTROWS(INFO.VIEW.TABLES()) EVALUATE ROW("v", COUNTROWS(FILTER(m, [Value] = 1)))'],
    ['a variable that holds a ROW', 'DEFINE VAR m = ROW("a", 1) EVALUATE ROW("v", SUMX(m, [Value]))'],
  ])('is refused: %s', (_name, query) => {
    expect(problem(query)).toMatch(NOT_THERE);
    expect(isMetadataOnlyDax(query)).toBe(false);
  });

  it('reads no name that ADDCOLUMNS adds but the x the app adds, so a table cannot be given a column to read through', () => {
    const added = (name: string) => `EVALUATE ROW("v", COUNTROWS(FILTER(ADDCOLUMNS(INFO.VIEW.MEASURES(), "${name}", 1), [${name}] = 1)))`;
    expect(problem(added('x'))).toBeNull();
    expect(problem(added('y'))).toMatch(/not a column the metadata queries read/);
  });

  it.each([
    ['Value of a list of numbers', 'EVALUATE ROW("v", SUMX({1, 2}, [Value]))'],
    ['Value of a list of texts', 'EVALUATE ROW("v", COUNTROWS(FILTER({"a", "b"}, [Value] = "a")))'],
    ['Type of the columns', 'EVALUATE ROW("v", COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [Type] = "Calculated")))'],
    ['a column of a view, in any letter case', 'EVALUATE ROW("v", COUNTROWS(FILTER(INFO.VIEW.COLUMNS(), [TYPE] = "a")))'],
    ['a name that ADDCOLUMNS adds, read by the function around it', 'EVALUATE ROW("v", COUNTROWS(FILTER(ADDCOLUMNS(INFO.VIEW.MEASURES(), "X", [Expression]), CONTAINSSTRING([x], "a"))))'],
    ['a name of the table that a function is inside of, read inside a function of a list', 'EVALUATE ROW("v", COUNTROWS(FILTER(INFO.VIEW.TABLES(), SUMX({"a"}, IF([StorageMode] = [Value], 1, 0)) > 0)))'],
    ['the columns of a variable that holds a table made of a view', withMeasures('COUNTROWS(FILTER(m, CONTAINSSTRING([x], "a") && NOT ISBLANK([Expression])))')],
  ])('is accepted: %s', (_name, query) => {
    expect(problem(query)).toBeNull();
  });
});
