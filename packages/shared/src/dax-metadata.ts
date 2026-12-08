/**
 * Which queries the `fabricIq` function answers with their rows. The function runs as the app owner, and the browser
 * decides what it asks for, so the function answers with the rows of a query only when the query is one of the metadata
 * reads that the app makes itself to profile a model (frontend: `lib/advisor/fabric-iq`), and gives a row count and the
 * column names for any other: a query that touches the data, a measure, TOPN and the like.
 *
 * The accepted queries are these, and no others (a query with other comments, letter case or spacing is the same query):
 *
 *  1. `EVALUATE ROW("name", value, ...)`, where each value is made only of: the functions COUNTROWS, COALESCE, IFERROR,
 *     FILTER, ADDCOLUMNS, ISBLANK, SUBSTITUTE, UPPER, UNICHAR, CONTAINSSTRING, LEN, IF and SUMX; INFO.VIEW.TABLES,
 *     INFO.VIEW.COLUMNS, INFO.VIEW.MEASURES and INFO.VIEW.RELATIONSHIPS (no other INFO function), with no argument; numbers
 *     and text; `{ "text", ... }` lists; the operators = > - * & | and the word NOT; the columns of those views
 *     that the app reads, `x` (which its measure logic query adds with ADDCOLUMNS) and `Value` (the column of a list),
 *     each only inside a function that goes through the rows of a table that has that column; and the variables the
 *     query declares. A value is a count, a flag or a literal: no column of a view and no cell of the data is a column
 *     of the result.
 *  2. The same after `DEFINE VAR name = value`, which is how the measure logic query keeps the measures in one variable.
 *     Nothing else can be defined: no MEASURE, TABLE, COLUMN or FUNCTION, and no second DEFINE.
 *  3. `EVALUATE SELECTCOLUMNS(FILTER(INFO.VIEW.TABLES(), [Name] IN { "text", ... }), "name", [Name], "mode", [StorageMode])`:
 *     the storage mode of the tables whose names are listed.
 *
 * The only name of a model object that a query can use is a table, in `COUNTROWS('Table')`, which gives its number of
 * rows (the row counts of a profile). A bare table name, a `Table[Column]`, a `[Measure]` or a [Column] that no table in
 * scope has (see below), any other function and any other operator is refused, as is everything after the statement
 * (ORDER BY, START AT, another EVALUATE).
 *
 * A variable is not visible in its own definition, as in DAX: `VAR Sales = COUNTROWS(Sales)` reads the table, not the
 * variable, so a name counts as a variable only after its definition.
 *
 * A bare [Column] is read from the table whose rows a FILTER, an ADDCOLUMNS or a SUMX goes through (its first argument,
 * which is read where the function stands, not in its own rows), and it must be a column of that table or of one that
 * encloses it: a name that no table in scope has is read by the engine as a measure of the model, and a measure is data,
 * so `SUMX({1}, [x])` would answer the grand total of a measure called x. A table is one of the four views (with the
 * columns of it that the app reads: [Type] belongs to INFO.VIEW.COLUMNS, not to INFO.VIEW.TABLES), a FILTER or an
 * ADDCOLUMNS of a table (with the names the ADDCOLUMNS adds, which its own other arguments do not see), a list of texts
 * and numbers (whose one column is Value), or a variable that `DEFINE VAR` made of one of these. Anything else, such as
 * a ROW, a list of other things or a variable made inside a function, has no column the check knows.
 *
 * It is a list of what is allowed, not of what is forbidden, read through the lexer of dax-lexer.ts, so a keyword in a
 * comment or in a text is never mistaken for code. Words and names are compared in ASCII only (JavaScript folds some
 * other letters, such as a dotless i, to ASCII), and a query with a control character or an invisible one is refused.
 * The frontend has a spec that runs the queries the app sends through it: when the app changes one, the spec fails until
 * this list is changed on purpose.
 *
 * Browser-safe: no Node.js imports.
 */
import { hasForbiddenCharacter, lex, type Token } from './dax-lexer.js';

/** The `fabricIq` function takes up to this many characters of a query. */
export const MAX_METADATA_QUERY_LENGTH = 4_000;

/** The views of the model that the app reads: the only INFO functions, each called with no argument, with the columns of the view that the app reads (lower case). */
const VIEW_COLUMNS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['INFO.VIEW.TABLES', new Set(['storagemode', 'expression', 'calculationgroupprecedence'])],
  ['INFO.VIEW.COLUMNS', new Set(['type'])],
  ['INFO.VIEW.MEASURES', new Set(['expression'])],
  ['INFO.VIEW.RELATIONSHIPS', new Set(['fromcardinality', 'tocardinality', 'crossfilteringbehavior', 'isactive'])],
]);

/** The other functions of the app's metadata queries: they count, filter, test, compare and spell text. */
const FUNCTIONS = new Set(
  'ROW COUNTROWS COALESCE IFERROR FILTER ADDCOLUMNS ISBLANK SUBSTITUTE UPPER UNICHAR CONTAINSSTRING LEN IF SUMX'.split(' ')
);

/** Functions that hand a row of their table argument to the other arguments, where a bare [Column] is valid. */
const ROW_CONTEXT_FUNCTIONS = new Set(['FILTER', 'ADDCOLUMNS', 'SUMX']);

/** The column of a list of text or numbers, `{ "a", "b" }`. */
const LIST_COLUMNS: ReadonlySet<string> = new Set(['value']);
const NO_COLUMNS: ReadonlySet<string> = new Set();

/** The names a bare [Column] may have (lower case): the columns of the views that the app reads, the one a list has, and `x`, which its measure logic query adds. */
const COLUMNS: ReadonlySet<string> = new Set([...[...VIEW_COLUMNS.values()].flatMap((columns) => [...columns]), ...LIST_COLUMNS, 'x']);

/** The words that are syntax, not a reference to something in the model. */
const KEYWORDS = new Set(['NOT']);

/** The operators and delimiters the app's queries use. */
const PUNCTUATION = new Set(['(', ')', '{', '}', ',', '=', '>', '-', '*', '&', '|']);

/** What a [Column] may come after: an opening parenthesis, a comma, `=` or `&` (and NOT or RETURN). Anything else would qualify it. */
const BEFORE_A_COLUMN = new Set(['(', ',', '=', '&']);

const ASCII_WORD = /^[A-Za-z0-9_.]+$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

const upper = (text: string) => text.replace(/[a-z]/g, (letter) => letter.toUpperCase());
const lower = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const isWord = (token: Token | undefined, text?: string): token is Token =>
  token !== undefined && token.kind === 'word' && (text === undefined || upper(token.text) === text);
const isPunct = (token: Token | undefined, text: string): token is Token => token !== undefined && token.kind === 'punct' && token.text === text;

/** The name in `[Name]`, with `]]` as the engine reads it, in ASCII lower case. */
const bracketName = (token: Token) => lower(token.text.slice(1, -1).replace(/\]\]/g, ']'));

/** The index of the parenthesis or brace that closes the one at `open`, or -1 when the group is not closed. */
function closingIndex(tokens: readonly Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.kind !== 'punct') continue;
    if (token.text === '(' || token.text === '{') depth++;
    else if (token.text === ')' || token.text === '}') {
      depth--;
      if (depth === 0) return i;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/** Whether every parenthesis and brace is closed by its own kind, in order. */
function isBalanced(tokens: readonly Token[]): boolean {
  const stack: string[] = [];
  for (const token of tokens) {
    if (token.kind !== 'punct') continue;
    if (token.text === '(' || token.text === '{') stack.push(token.text);
    else if (token.text === ')' && stack.pop() !== '(') return false;
    else if (token.text === '}' && stack.pop() !== '{') return false;
  }
  return stack.length === 0;
}

/** The arguments of a call (the tokens between its parentheses), split at the commas that are not inside a group. */
function splitArguments(tokens: readonly Token[]): Token[][] {
  const args: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (isPunct(token, '(') || isPunct(token, '{')) depth++;
    else if (isPunct(token, ')') || isPunct(token, '}')) depth--;
    if (depth === 0 && isPunct(token, ',')) args.push([]);
    else args[args.length - 1].push(token);
  }
  return args;
}

/** The name a text gives a column, as the engine reads it, in ASCII lower case. */
const textName = (token: Token) => lower(token.text.slice(1, -1).replace(/""/g, '"'));

/**
 * The columns that a bare [Column] can be in the rows of the table the tokens make, or none. A name that no table in
 * scope has could only be a measure of the model, whose total would then come back in the row: so a table is only what
 * the app goes through, and only with the columns that it has:
 *  - one of the four views, with the columns of it that the app reads;
 *  - a FILTER of a table, with the columns of that table, and an ADDCOLUMNS of a table, with those and the names it adds;
 *  - a list of texts and numbers, `{ "a", "b" }`, with its one column, Value (a list of anything else has other columns);
 *  - a variable that holds one of these, as `DEFINE VAR` declares it.
 * `variable` is the columns of the variable of that name (upper case), or undefined when there is none.
 */
function columnsOf(tokens: readonly Token[], variable: (name: string) => ReadonlySet<string> | undefined): ReadonlySet<string> {
  const head: Token | undefined = tokens[0];
  if (head === undefined) return NO_COLUMNS;
  if (tokens.length === 1 && head.kind === 'word') return variable(upper(head.text)) ?? NO_COLUMNS;
  if (head.kind === 'punct' && head.text === '{') {
    const elements = closingIndex(tokens, 0) === tokens.length - 1 ? splitArguments(tokens.slice(1, -1)) : [];
    const isList = elements.length > 0 && elements.every((element) => element.length === 1 && (element[0].kind === 'string' || element[0].kind === 'number'));
    return isList ? LIST_COLUMNS : NO_COLUMNS;
  }
  if (head.kind !== 'word' || !isPunct(tokens[1], '(') || closingIndex(tokens, 1) !== tokens.length - 1) return NO_COLUMNS;
  const name = upper(head.text);
  const view = VIEW_COLUMNS.get(name);
  if (view !== undefined) return tokens.length === 3 ? view : NO_COLUMNS;
  if (name !== 'FILTER' && name !== 'ADDCOLUMNS') return NO_COLUMNS;
  const args = splitArguments(tokens.slice(2, -1));
  const table = columnsOf(args[0], variable);
  if (name === 'FILTER') return table;
  const added = args.filter((arg, index) => index % 2 === 1 && arg.length === 1 && arg[0].kind === 'string').map((arg) => textName(arg[0]));
  return new Set([...table, ...added]);
}

interface Frame {
  /** The function whose arguments this group of parentheses holds, in upper case; empty for a brace or a plain group. */
  fn: string;
  /** The variables declared in this group: visible to it and to the groups inside it, with the columns of the table each holds (none for a value). */
  vars: Map<string, ReadonlySet<string>>;
  /** The variable whose definition is being read: it becomes visible at the next VAR or at RETURN. */
  pending: string | null;
  /** Where the first argument of the function starts. */
  argStart: number;
  /**
   * The columns of the table whose rows the other arguments of a function that goes through rows are read for. It is
   * not known before the first argument ends, and what that argument says is read where it stands, not in these rows.
   */
  columns: ReadonlySet<string> | null;
}

/**
 * Why the tokens of one value are not made only of what the metadata queries use, or null when they are. `declared`
 * are the variables a DEFINE made, with their columns, which every group sees.
 */
function valueProblem(tokens: readonly Token[], declared: ReadonlyMap<string, ReadonlySet<string>>): string | null {
  if (tokens.length === 0) return 'it has an empty value';
  const frames: Frame[] = [{ fn: '', vars: new Map(declared), pending: null, argStart: 0, columns: null }];
  const visible = (name: string) => frames.some((frame) => frame.vars.has(name));
  const variable = (name: string) => {
    for (let depth = frames.length - 1; depth >= 0; depth--) {
      const columns = frames[depth].vars.get(name);
      if (columns !== undefined) return columns;
    }
    return undefined;
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    if (token.kind === 'string' || token.kind === 'number') continue;

    if (token.kind === 'punct') {
      if (!PUNCTUATION.has(token.text)) return `it uses the operator ${token.text}`;
      if (token.text === '(' || token.text === '{') {
        const fn = token.text === '(' && isWord(prev) ? upper(prev.text) : '';
        frames.push({ fn, vars: new Map(), pending: null, argStart: i + 1, columns: null });
      } else if (token.text === ')' || token.text === '}') {
        frames.pop();
      } else if (token.text === ',') {
        const frame = frames[frames.length - 1];
        if (ROW_CONTEXT_FUNCTIONS.has(frame.fn) && frame.columns === null) frame.columns = columnsOf(tokens.slice(frame.argStart, i), variable);
      }
      continue;
    }

    if (token.kind === 'quoted') {
      // The one name of the model a query may use is a table whose rows are counted: nothing of its content is read.
      if (isPunct(prev, '(') && isWord(tokens[i - 2], 'COUNTROWS') && isPunct(next, ')')) continue;
      return `it refers to the table ${token.text}, which only COUNTROWS may read`;
    }

    if (token.kind === 'bracket') {
      const unqualified = prev !== undefined && ((prev.kind === 'punct' && BEFORE_A_COLUMN.has(prev.text)) || isWord(prev, 'NOT') || isWord(prev, 'RETURN'));
      if (!unqualified) return `it uses ${token.text} as a reference to something in the model`;
      const column = bracketName(token);
      if (!COLUMNS.has(column)) return `${token.text} is not a column the metadata queries read, and could be a measure`;
      if (!frames.some((frame) => ROW_CONTEXT_FUNCTIONS.has(frame.fn))) return `${token.text} is not read from the rows of a table, and could be a measure`;
      if (!frames.some((frame) => frame.columns?.has(column))) return `${token.text} is not a column of a table whose rows it is read from, and could be a measure`;
      continue;
    }

    // A word.
    if (!ASCII_WORD.test(token.text)) return `it uses the name ${token.text}, which is not plain ASCII`;
    const name = upper(token.text);
    const frame = frames[frames.length - 1];
    if (isPunct(next, '(')) {
      if (VIEW_COLUMNS.has(name)) {
        if (!isPunct(tokens[i + 2], ')')) return `${token.text} takes no argument here`;
      } else if (!FUNCTIONS.has(name)) {
        return `it calls ${token.text}, which can read or compute more than the metadata queries do`;
      }
      continue;
    }
    if (name === 'VAR') {
      const named = tokens[i + 1];
      if (frames.length < 2) return 'it has a VAR outside a function, and only the one `DEFINE VAR` is allowed there';
      if (!isWord(named) || !IDENTIFIER.test(named.text) || !isPunct(tokens[i + 2], '=')) return 'it has a VAR that is not `VAR name =`';
      if (frame.pending !== null) frame.vars.set(frame.pending, NO_COLUMNS);
      frame.pending = upper(named.text);
      i += 2;
      continue;
    }
    if (name === 'RETURN') {
      if (frame.pending !== null) frame.vars.set(frame.pending, NO_COLUMNS);
      frame.pending = null;
      continue;
    }
    if (KEYWORDS.has(name) || visible(name)) continue;
    return `it refers to ${token.text}, which could be a table or a measure`;
  }
  return null;
}

/** The tokens of a pattern: `w:WORD`, `p:(`, `b:name` (a [name], in lower case) or `s` (a text). */
type Pattern = readonly string[];

/** Whether the tokens from `from` on start with the pattern. */
function startsWith(tokens: readonly Token[], from: number, pattern: Pattern): boolean {
  return pattern.every((step, offset) => {
    const token = from + offset >= 0 ? tokens[from + offset] : undefined;
    if (token === undefined) return false;
    if (step === 's') return token.kind === 'string';
    const value = step.slice(2);
    if (step.startsWith('w:')) return isWord(token, value);
    if (step.startsWith('p:')) return isPunct(token, value);
    return token.kind === 'bracket' && bracketName(token) === value;
  });
}

const MODES_HEAD: Pattern = ['w:SELECTCOLUMNS', 'p:(', 'w:FILTER', 'p:(', 'w:INFO.VIEW.TABLES', 'p:(', 'p:)', 'p:,', 'b:name', 'w:IN', 'p:{'];
const MODES_TAIL: Pattern = ['p:}', 'p:)', 'p:,', 's', 'p:,', 'b:name', 'p:,', 's', 'p:,', 'b:storagemode', 'p:)'];

/** Whether the tokens are the storage mode query: at least one table name as a text, with commas between, from the head to the tail. */
function isStorageModes(tokens: readonly Token[]): boolean {
  const tailAt = tokens.length - MODES_TAIL.length;
  if (!startsWith(tokens, 0, MODES_HEAD) || !startsWith(tokens, tailAt, MODES_TAIL)) return false;
  const names = tokens.slice(MODES_HEAD.length, tailAt);
  return names.length % 2 === 1 && names.every((token, index) => (index % 2 === 0 ? token.kind === 'string' : isPunct(token, ',')));
}

/**
 * Why a query is not one of the metadata reads that the app makes, or null when it is one: see the list at the top of
 * this file. A query that is refused gets a short phrase, for the logs and the specs.
 */
export function daxMetadataProblem(dax: unknown): string | null {
  if (typeof dax !== 'string') return 'the query is not text';
  if (dax.length === 0 || dax.length > MAX_METADATA_QUERY_LENGTH) return `the query is empty or longer than ${MAX_METADATA_QUERY_LENGTH} characters`;
  if (hasForbiddenCharacter(dax)) return 'the query contains control or invisible characters';
  const lexed = lex(dax);
  if ('error' in lexed) return lexed.error;
  const { tokens } = lexed;
  if (!isBalanced(tokens)) return 'parentheses or braces are not balanced';

  // [DEFINE VAR name = value] EVALUATE body
  const declared = new Map<string, ReadonlySet<string>>();
  let evaluateAt = 0;
  if (isWord(tokens[0], 'DEFINE')) {
    const name = tokens[2];
    if (!isWord(tokens[1], 'VAR') || !isWord(name) || !IDENTIFIER.test(name.text) || !isPunct(tokens[3], '=')) {
      return 'the only thing the query may define is `DEFINE VAR name =`';
    }
    evaluateAt = tokens.findIndex((token, index) => index > 3 && isWord(token, 'EVALUATE') && isBalanced(tokens.slice(4, index)));
    if (evaluateAt < 0) return 'the query needs an EVALUATE statement';
    const definition = tokens.slice(4, evaluateAt);
    const problem = valueProblem(definition, declared);
    if (problem !== null) return problem;
    declared.set(upper(name.text), columnsOf(definition, () => undefined));
  }
  if (!isWord(tokens[evaluateAt], 'EVALUATE')) return 'the query needs an EVALUATE statement';
  const body = tokens.slice(evaluateAt + 1);

  if (startsWith(body, 0, ['w:SELECTCOLUMNS'])) {
    return isStorageModes(body) ? null : 'it is not the storage mode query of the app';
  }
  if (!startsWith(body, 0, ['w:ROW', 'p:(']) || closingIndex(body, 1) !== body.length - 1) {
    return 'after EVALUATE it has something other than one ROW(...)';
  }

  // ROW("name", value, "name", value, ...)
  const args = splitArguments(body.slice(2, -1));
  if (args.length < 2 || args.length % 2 !== 0) return 'ROW needs a text and a value for each column';
  for (let index = 0; index < args.length; index += 2) {
    if (args[index].length !== 1 || args[index][0].kind !== 'string') return 'each column of ROW needs its name as a text';
    const problem = valueProblem(args[index + 1], declared);
    if (problem !== null) return problem;
  }
  return null;
}

/** Whether a query is one of the metadata reads that the app makes, whose rows the `fabricIq` function may return. */
export const isMetadataOnlyDax = (dax: unknown): boolean => daxMetadataProblem(dax) === null;
