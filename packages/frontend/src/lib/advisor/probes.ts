/**
 * Probe queries: validation of the DAX the advisor agent proposes, the plan the admin approves, and
 * the gate that decides every ExecuteQuery approval request of the agent.
 *
 * The gate is the only thing that stands between the agent and the model's data, so it fails closed:
 * anything it cannot read, classify or match is denied with a short reason the agent can act on.
 *
 * DAX is read with a small lexer (comments, strings, 'Table' names and [Column] names are tokens)
 * instead of regular expressions on the raw text, so a keyword inside a comment or a string is never
 * mistaken for code. The lexer follows the engine on every point that could hide code from the
 * gate: line comments end at any line terminator, block comments do not nest, and characters that
 * are invisible or that some parsers treat as a line break are refused.
 */
import {
  COMPLEXITIES,
  MAX_TEST_QUERIES,
  ProbePlanRequestSchema,
  type Complexity,
  type ComplexityMix,
  type MeasuredQuestion,
  type ProbeOrigin,
  type ProbePlanRequest,
  type ProbePlanResult,
  type QueryTier,
} from './contracts';
import { lex, type Token } from './dax-lexer';
import { shapeOf, type Calc, type DaxShape, type Shape } from './dax-shape';
import type { CatalogIndex } from './model-catalog';
import { coverageOf, type Coverage } from './probe-coverage';
import { normalizeMix } from './probe-settings';

export const MAX_PROBE_DAX_LENGTH = 4_000;
export const MAX_METADATA_DAX_LENGTH = 2_000;
export const MAX_QUERIES_PER_CALL = 4;
export const MAX_PROBE_ROWS = 100;
export const MAX_PROBE_EXECUTIONS = MAX_TEST_QUERIES;
/** Above this many executions the plan carries a warning. */
const MANY_EXECUTIONS = 50;

/** Control characters, and characters that are invisible or that some parsers read as a line break. */
function isForbiddenCharacter(c: number): boolean {
  if (c < 0x20) return c !== 0x09 && c !== 0x0a && c !== 0x0d;
  return (
    (c >= 0x7f && c <= 0x9f) ||
    c === 0x00ad ||
    c === 0x061c ||
    c === 0x180e ||
    (c >= 0x200b && c <= 0x200f) ||
    c === 0x2028 ||
    c === 0x2029 ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2060 && c <= 0x2064) ||
    (c >= 0x2066 && c <= 0x2069) ||
    c === 0xfeff ||
    (c >= 0xe0000 && c <= 0xe007f)
  );
}

function hasForbiddenCharacter(text: string): boolean {
  for (const ch of text) if (isForbiddenCharacter(ch.codePointAt(0) ?? 0)) return true;
  return false;
}

/* ----------------------------------------------------------------------------------------- *
 * Reading a query
 * ----------------------------------------------------------------------------------------- */

export type QueryKind = 'metadata' | 'probe' | 'invalid';

/** How far a query reaches into the model: the tables and the columns of them it names. */
export interface DaxReach {
  tables: number;
  columns: number;
}

export interface DaxAnalysis {
  kind: QueryKind;
  /** Why the query is invalid. Null for metadata and probe queries. */
  reason: string | null;
  /** For a probe: why it is not a pure metadata query, for example "it refers to the table 'Sales'". Null otherwise. */
  notMetadata: string | null;
  /** Comments removed, whitespace collapsed, trimmed. Empty when the text could not be read. */
  normalized: string;
  /**
   * What the gate compares: the lower-cased tokens, so spacing around punctuation does not matter
   * either. Two queries with the same key only differ by comments, whitespace and letter case.
   */
  key: string;
  /** The tables and columns named as `Table[Column]`. Zero when the text could not be read. */
  reach: DaxReach;
}

const upper = (token: Token) => token.text.toUpperCase();
const isWord = (token: Token | undefined, text?: string): token is Token =>
  token !== undefined && token.kind === 'word' && (text === undefined || upper(token) === text);
const isPunct = (token: Token | undefined, text: string): token is Token =>
  token !== undefined && token.kind === 'punct' && token.text === text;

/** Structure of a DAX query: [DEFINE ...] EVALUATE expression [ORDER BY ...] [START AT ...]. */
function structureProblem(tokens: Token[]): string | null {
  const stack: string[] = [];
  let evaluateAt = -1;
  let evaluates = 0;
  let defineAt = -1;
  let defines = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'punct') {
      if (t.text === '(' || t.text === '{') stack.push(t.text);
      else if (t.text === ')' && stack.pop() !== '(') return 'Parentheses or braces are not balanced.';
      else if (t.text === '}' && stack.pop() !== '{') return 'Parentheses or braces are not balanced.';
    } else if (isWord(t, 'EVALUATE')) {
      evaluates++;
      if (stack.length > 0) return 'EVALUATE must be at the top level of the query.';
      if (evaluateAt < 0) evaluateAt = i;
    } else if (isWord(t, 'DEFINE')) {
      defines++;
      if (defineAt < 0) defineAt = i;
    }
  }

  if (stack.length > 0) return 'Parentheses or braces are not balanced.';
  if (evaluates === 0) return 'The query needs an EVALUATE statement.';
  if (evaluates > 1) return 'The query has more than one EVALUATE: send one EVALUATE per query.';
  if (defines > 1 || (defines === 1 && (defineAt !== 0 || evaluateAt === 1))) {
    return 'DEFINE can appear once, at the start, before EVALUATE.';
  }
  if (evaluateAt > 0 && defines === 0) return 'Only a DEFINE block can come before EVALUATE.';
  if (evaluateAt === tokens.length - 1) return 'EVALUATE needs a table expression.';
  return null;
}

/* ----------------------------------------------------------------------------------------- *
 * Metadata queries
 * ----------------------------------------------------------------------------------------- */

/**
 * A pure metadata query only reads INFO.* output. It must not be able to reach the data, so besides
 * the 'Table' and Table[Column] references the brief names it refuses what slips past those:
 * an unquoted table name, a function that computes or reads the model (CALCULATE, GENERATESERIES,
 * COLUMNSTATISTICS, a user-defined function ...) and a bare [Name] that could be a measure.
 *
 * A bare [Name] is accepted when it is a column that the INFO.VIEW.* / INFO.FUNCTIONS functions
 * return (verified against a live model) or an alias that the query itself defines as a string,
 * and only where a column of a row can be read (see `metadataBlocker`).
 */
const INFO_COLUMNS = new Set(
  [
    // INFO.VIEW.TABLES, INFO.VIEW.COLUMNS, INFO.VIEW.MEASURES, INFO.VIEW.RELATIONSHIPS
    ...'ID Name Model DataCategory Description IsHidden StorageMode TableStorage Expression ShowAsVariationOnly IsPrivate CalculationGroupPrecedence LineageTag'.split(' '),
    ...'Table DataType IsUnique IsKey IsNullable Alignment SummarizeBy ColumnStorage Type SourceColumn FormatString IsAvailableInMDX SortByColumn GroupingBehavior SourceProviderType DisplayFolder AlternateOf StringIndexingBehavior FullTextIndexingBehavior'.split(' '),
    ...'State KPIID IsSimpleMeasure DetailRowsDefinition FormatStringDefinition'.split(' '),
    ...'Relationship IsActive CrossFilteringBehavior RelyOnReferentialIntegrity FromTable FromColumn FromCardinality ToTable ToColumn ToCardinality SecurityFilteringBehavior'.split(' '),
    // INFO.FUNCTIONS
    ...'FUNCTION_NAME DESCRIPTION PARAMETER_LIST RETURN_TYPE ORIGIN INTERFACE_NAME LIBRARY_NAME DLL_NAME HELP_FILE HELP_CONTEXT OBJECT CAPTION PARAMETERINFO DIRECTQUERY_PUSHABLE VISUAL_CALCULATIONS_INFO'.split(' '),
    // Common columns of the model-wide INFO.* functions that need more permissions
    ...'TableID ColumnID ExplicitName InferredName ModifiedTime StructureModifiedTime RefreshedTime'.split(' '),
  ].map((name) => name.toLowerCase())
);

/** Functions that only reshape, filter, count or format rows they are given. */
const WRAPPER_FUNCTIONS = new Set(
  (
    'ROW SELECTCOLUMNS ADDCOLUMNS FILTER SUMMARIZE TOPN TOPNSKIP DISTINCT VALUES UNION EXCEPT INTERSECT ' +
    'NATURALINNERJOIN NATURALLEFTOUTERJOIN GROUPBY CURRENTGROUP TOCSV TOJSON ' +
    'COUNTROWS COUNT COUNTA COUNTBLANK COUNTX COUNTAX SUM SUMX AVERAGE AVERAGEX MIN MAX MINX MAXX MEDIAN ' +
    'DISTINCTCOUNT DISTINCTCOUNTNOBLANK CONCATENATEX CONCATENATE COMBINEVALUES ' +
    'IF IF.EAGER IFERROR SWITCH COALESCE AND OR NOT TRUE FALSE BLANK ISBLANK ISEMPTY ISERROR ISNUMBER ISTEXT ISNONTEXT ' +
    'CONTAINS CONTAINSROW CONTAINSSTRING CONTAINSSTRINGEXACT SEARCH FIND LEFT RIGHT MID LEN UPPER LOWER TRIM ' +
    'SUBSTITUTE REPLACE EXACT FORMAT VALUE INT ROUND ROUNDUP ROUNDDOWN ABS MOD DIVIDE'
  ).split(' ')
);

/** Words that are part of the query syntax, not a reference to something in the model. */
const SYNTAX_WORDS = new Set(['EVALUATE', 'DEFINE', 'ORDER', 'BY', 'START', 'AT', 'VAR', 'RETURN', 'IN', 'NOT', 'TRUE', 'FALSE']);
/** Words after which a [Name] is a bare reference, not a qualified Table[Column]. */
const BEFORE_BARE_REFERENCE = new Set(['BY', 'RETURN', 'NOT']);
/** Functions that hand a row of their table argument to the other arguments, where a bare [Column] is valid. */
const ROW_CONTEXT_FUNCTIONS = new Set(
  'FILTER SELECTCOLUMNS ADDCOLUMNS SUMMARIZE GROUPBY TOPN TOPNSKIP SUMX AVERAGEX MINX MAXX COUNTX COUNTAX CONCATENATEX'.split(' ')
);
const INFO_FUNCTION = /^INFO\.[A-Z][A-Z0-9_]*(?:\.[A-Z][A-Z0-9_]*)*$/i;

function bracketName(token: Token): string {
  return token.text.slice(1, -1).replace(/\]\]/g, ']').toLowerCase();
}

function stringValue(token: Token): string {
  return token.text.slice(1, -1).replace(/""/g, '"').toLowerCase();
}

/**
 * Why a query is not a pure metadata query, or null when it is one. The first finding is returned;
 * it explains a `probe` classification in traces and tests.
 *
 * A bare [Name] can be a column of the row a function is iterating, or a measure, and only the
 * first is metadata. Besides being a known INFO column or a query alias, it must therefore sit in
 * the arguments of a function that iterates a table (FILTER, SELECTCOLUMNS ...) or after ORDER BY.
 */
function metadataBlocker(tokens: Token[]): string | null {
  const aliases = new Set(tokens.filter((t) => t.kind === 'string').map(stringValue));
  // One frame per group of parentheses or braces: the function it belongs to, and the VARs it declares.
  // A VAR is only visible inside the group it is declared in.
  const frames: { fn: string; vars: Set<string> }[] = [{ fn: '', vars: new Set() }];
  let afterOrderBy = false;
  let infoCalls = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    if (t.kind === 'punct') {
      if (t.text === '(' || t.text === '{') frames.push({ fn: isWord(prev) ? upper(prev) : '', vars: new Set() });
      else if (t.text === ')' || t.text === '}') frames.pop();
    } else if (t.kind === 'quoted') {
      return `it refers to the table ${t.text}`;
    } else if (t.kind === 'bracket') {
      const qualified =
        prev !== undefined &&
        (prev.kind === 'quoted' || (prev.kind === 'word' && !BEFORE_BARE_REFERENCE.has(upper(prev))));
      if (qualified) return `it refers to the column ${prev.text}${t.text}`;
      const name = bracketName(t);
      if (!INFO_COLUMNS.has(name) && !aliases.has(name)) return `${t.text} is not a column of an INFO function and could be a measure`;
      if (!afterOrderBy && !frames.some((f) => ROW_CONTEXT_FUNCTIONS.has(f.fn))) {
        return `${t.text} is not read from the rows of a table and could be a measure`;
      }
    } else if (t.kind === 'word') {
      const name = upper(t);
      if (isWord(prev, 'VAR')) {
        frames[frames.length - 1].vars.add(name);
      } else if (SYNTAX_WORDS.has(name)) {
        if (name === 'BY' && isWord(prev, 'ORDER')) afterOrderBy = true;
      } else if (isPunct(next, '(')) {
        if (INFO_FUNCTION.test(t.text)) infoCalls++;
        else if (!WRAPPER_FUNCTIONS.has(name)) return `it calls ${t.text}, which can read or compute more than INFO output`;
      } else if (name === 'ASC' || name === 'DESC') {
        // A sort direction follows an expression. After "(" or a name it would be an unquoted table.
        if (prev === undefined || isPunct(prev, '(') || isWord(prev)) return `it refers to ${t.text}, which could be a table`;
      } else if (!frames.some((f) => f.vars.has(name))) {
        return `it refers to ${t.text}, which could be a table or a measure`;
      }
    }
  }
  return infoCalls > 0 ? null : 'it has no INFO function call';
}

/* ----------------------------------------------------------------------------------------- *
 * Public: analysis, classification, validation
 * ----------------------------------------------------------------------------------------- */

const NO_READING = { normalized: '', key: '', reach: { tables: 0, columns: 0 } };

/**
 * The tables and columns a query names, as `Table[Column]` or `'Table'[Column]`: a measure written as `[Name]` has
 * no table, and the name a `MEASURE` definition gives is not a reference. It counts what the query can see, not
 * whether it needs it, and a table of measures counts like any other: it tells how wide a query is, not how heavy.
 */
function reachOf(tokens: Token[]): DaxReach {
  const tables = new Set<string>();
  const columns = new Set<string>();
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    const table = tokens[i - 1];
    if (token.kind !== 'bracket' || token.spaceBefore || (table.kind !== 'quoted' && table.kind !== 'word')) continue;
    if (isWord(tokens[i - 2], 'MEASURE') || isWord(tokens[i - 2], 'COLUMN')) continue;
    const name = table.text.toLowerCase();
    tables.add(name);
    columns.add(`${name}${token.text.toLowerCase()}`);
  }
  return { tables: tables.size, columns: columns.size };
}

export function analyzeDax(dax: unknown): DaxAnalysis {
  const invalid = (reason: string, rest: { normalized: string; key: string; reach: DaxReach } = NO_READING): DaxAnalysis => ({
    kind: 'invalid',
    reason,
    notMetadata: null,
    ...rest,
  });

  if (typeof dax !== 'string') return invalid('The query must be text.');
  if (dax.length > MAX_PROBE_DAX_LENGTH) return invalid(`The query is longer than ${MAX_PROBE_DAX_LENGTH} characters.`);
  if (hasForbiddenCharacter(dax)) return invalid('The query contains control or invisible characters.');

  const lexed = lex(dax);
  if ('error' in lexed) return invalid(lexed.error);
  const { tokens } = lexed;
  if (tokens.length === 0) return invalid('The query is empty.');

  const reading = {
    normalized: tokens.map((t) => (t.spaceBefore ? ' ' : '') + t.text).join(''),
    key: tokens.map((t) => t.text.toLowerCase()).join('\u0001'),
    reach: reachOf(tokens),
  };
  const problem = structureProblem(tokens);
  if (problem) return invalid(problem, reading);

  const blocker =
    dax.length > MAX_METADATA_DAX_LENGTH ? `it is longer than ${MAX_METADATA_DAX_LENGTH} characters` : metadataBlocker(tokens);
  return { kind: blocker === null ? 'metadata' : 'probe', reason: null, notMetadata: blocker, ...reading };
}

/** `metadata`: INFO.* reads only, cheap and auto-approved. `probe`: runs real work, needs a plan. */
export function classifyQuery(dax: string): QueryKind {
  return analyzeDax(dax).kind;
}

export const METADATA_NEEDS_NO_PLAN = 'This is a metadata query, and metadata queries need no plan: run it directly.';

export function validateProbeDax(dax: string): { ok: true; normalized: string } | { ok: false; reason: string } {
  const analysis = analyzeDax(dax);
  if (analysis.kind === 'invalid') return { ok: false, reason: analysis.reason ?? 'The query is not valid.' };
  if (analysis.kind === 'metadata') return { ok: false, reason: METADATA_NEEDS_NO_PLAN };
  return { ok: true, normalized: analysis.normalized };
}

/* ----------------------------------------------------------------------------------------- *
 * Probe plan
 * ----------------------------------------------------------------------------------------- */

export interface ApprovedPattern {
  id: string;
  tier: QueryTier;
  description: string;
  /** The query as the agent wrote it. The gate accepts it with other comments, spacing and letter case. */
  dax: string;
  /** Normalized: the weights of a plan sum to 1. */
  weight: number;
  /**
   * How many times the pattern runs: the plan's budget shared out by weight, at least once each. The hours of the
   * Capacity Metrics app cannot tell the queries of one hour apart, so what the probes cost on average is the average
   * of the executions, and the mix of the executions has to be the mix of the weights.
   */
  executions: number;
  /** The tables and columns the query names: how wide it is. */
  reach: DaxReach;
  /** How heavy the query is by its shape, read by the app from the DAX. */
  complexity?: Complexity;
  /** The kinds of business question it asks, and the calculations it makes. */
  shapes?: Shape[];
  calcs?: Calc[];
  /** What made it this heavy, in a few words each. */
  why?: string[];
  /** The tables it names and the measures of the model it uses. */
  tables?: string[];
  measures?: string[];
}

/** A question of the admin's own that the model could not answer, and why. */
export interface UnansweredQuestion {
  id: string;
  text: string;
  reason: string;
}

export interface ProbePlan {
  id: string;
  modelArtifactId: string;
  modelName: string;
  /** Executions per pattern on average. */
  repeats: number;
  patterns: ApprovedPattern[];
  totalExecutions: number;
  warnings: string[];
  /** What the admin asked for, when they asked: how many test queries and how heavy. */
  asked?: { queries: number; mix: ComplexityMix | null } | null;
  /** How the queries spread over the model. */
  coverage?: Coverage;
  /** What the plan measures. Test queries when it does not say. */
  origin?: ProbeOrigin;
  /** The admin's own questions: how many they gave, and the ones that have no query. */
  questions?: { asked: number; unanswered: UnansweredQuestion[] };
}

function newPlanId(now: Date): string {
  const random = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  return `probe-${now.getTime().toString(36)}-${random}`;
}

/**
 * Shares `total` executions out by weight, each pattern at least once, so the sum is exactly `total`: the floor
 * of each share first, then the executions left to the biggest remainders (the earlier pattern on a tie). When the
 * minimum of one each takes more than its share, the most-run patterns give executions back.
 */
export function allocateExecutions(weights: number[], total: number): number[] {
  const count = weights.length;
  if (count === 0) return [];
  const sum = weights.reduce((acc, w) => acc + w, 0);
  const shares = weights.map((w) => (sum > 0 ? (w / sum) * total : total / count));
  const given = shares.map((share) => Math.max(1, Math.floor(share)));
  let left = total - given.reduce((acc, n) => acc + n, 0);

  const byRemainder = shares.map((share, index) => ({ index, remainder: share - Math.floor(share) })).sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; left > 0; i = (i + 1) % count) {
    given[byRemainder[i].index] += 1;
    left -= 1;
  }
  while (left < 0) {
    const most = given.reduce((top, n, index) => (n > given[top] ? index : top), 0);
    if (given[most] <= 1) break;
    given[most] -= 1;
    left += 1;
  }
  return given;
}

/** A query that names this many tables, and this many columns, reaches the way a data agent's deeper questions do. */
export const WIDE_TABLES = 3;
export const WIDE_COLUMNS = 4;

/** What the plan builder needs besides the request. */
export interface PlanContext {
  /** The model's names: every query is checked against them and the spread over the model is measured. */
  catalog?: CatalogIndex | null;
  /** What the admin asked for. It takes the place of what the advisor put in the request. */
  settings?: { queries: number; mix: ComplexityMix } | null;
  /** How many times the advisor was sent back for this model already: the checks that only advise let a plan through after the second. */
  attempt?: number;
  /** The questions the admin gave, for a plan with origin "questions": what the plan has to cover. */
  questions?: MeasuredQuestion[] | null;
}

/** After this many refusals a plan that fails only the advisory checks (spread, mix, names) goes through, with the gaps said as warnings. */
export const ADVISORY_REFUSALS = 2;

interface Candidate {
  pattern: ProbePlanRequest['patterns'][number];
  reach: DaxReach;
  shape: ReturnType<typeof shapeOf>;
}

const idList = (ids: string[]) => ids.map((id) => `"${id}"`).join(', ');

/** The most characters of real names a refusal carries: the lists are for finding the right name, not for reading the model. */
const NAMES_LIMIT = 2400;

/**
 * What the model really has where queries named something it does not, to put at the end of a refusal. The outline the advisor
 * writes from is a cut, so a name it could not see is a guess, and a refusal that only says "not found" leaves it guessing again.
 */
function namesToUse(named: { shape: DaxShape }[]): string {
  const hints = [...new Set(named.flatMap((k) => k.shape.hints))].join(' | ');
  if (hints === '') return 'Use only names from the outline.';
  return `The model's own names, use exactly these: ${hints.length > NAMES_LIMIT ? `${hints.slice(0, NAMES_LIMIT)}…` : hints}.`;
}

/** The weight of each pattern: the advisor's own, or, when a mix was asked for, each class gets its share and its patterns divide it. */
function planWeights(kept: Candidate[], mix: ComplexityMix | null): number[] {
  const own = kept.map((k) => k.pattern.weight);
  if (!mix) return own;
  const present = COMPLEXITIES.filter((c) => kept.some((k) => k.shape.complexity === c));
  // A class the plan has no query for gives its share to the others.
  const shares = normalizeMix(Object.fromEntries(present.map((c) => [c, mix[c]])));
  if (!shares) return own;
  return kept.map((k) => {
    const peers = kept.filter((o) => o.shape.complexity === k.shape.complexity);
    const sum = peers.reduce((total, o) => total + o.pattern.weight, 0);
    return (shares[k.shape.complexity] / 100) * (sum > 0 ? k.pattern.weight / sum : 1 / peers.length);
  });
}

/** What the advisor is told when it plans the admin's questions and the admin has given none. */
export const NO_QUESTIONS =
  'The admin has not given any question to measure. Questions are typed on the Calibrate tab: ask the admin to type them there, or plan test queries (leave origin out).';

const questionLabel = (q: MeasuredQuestion) => `"${q.id}" (${q.text.length > 70 ? `${q.text.slice(0, 67)}…` : q.text})`;

/**
 * The plan for the admin's own questions. The app holds the list, so the plan is checked against it and not against what
 * the advisor says it did: every question has exactly one query or is declared unanswerable, with a reason the admin
 * reads, the description of a query is the admin's own wording, and each query runs once, all with the same weight
 * (the admin did not say which question is asked more).
 */
function buildQuestionsPlan(
  request: ProbePlanRequest,
  now: Date,
  context: PlanContext
): { ok: true; plan: ProbePlan } | { ok: false; issues: string[] } {
  const list = context.questions ?? [];
  if (list.length === 0) return { ok: false, issues: [NO_QUESTIONS] };
  const index = context.catalog ?? null;
  const attempt = context.attempt ?? 0;
  const byId = new Map(list.map((q) => [q.id.toLowerCase(), q]));

  const issues: string[] = [];
  const answered = new Set<string>();
  const queries = new Map<string, string>();
  const kept: (Candidate & { question: MeasuredQuestion })[] = [];
  for (const pattern of request.patterns) {
    const question = byId.get(pattern.id.trim().toLowerCase());
    if (!question) {
      issues.push(`Pattern "${pattern.id}" is not one of the admin's questions: use their ids (${list.map((q) => q.id).join(', ')}).`);
      continue;
    }
    if (answered.has(question.id)) {
      issues.push(`Question "${question.id}" has more than one pattern: write one query for each question.`);
      continue;
    }
    answered.add(question.id);
    const analysis = analyzeDax(pattern.dax);
    if (analysis.kind === 'invalid') issues.push(`${questionLabel(question)}: ${analysis.reason}`);
    else if (analysis.kind === 'metadata') issues.push(`${questionLabel(question)}: ${METADATA_NEEDS_NO_PLAN}`);
    else if (queries.has(analysis.key)) {
      issues.push(`${questionLabel(question)} has the same query as "${queries.get(analysis.key)}": write one of its own, or list it under unanswered with the reason.`);
    } else {
      queries.set(analysis.key, question.id);
      kept.push({ pattern, question, reach: analysis.reach, shape: shapeOf(pattern.dax, index) });
    }
  }

  const unanswered = new Map<string, string>();
  for (const item of request.unanswered ?? []) {
    const question = byId.get(item.id.trim().toLowerCase());
    if (!question) issues.push(`unanswered "${item.id}" is not one of the admin's questions.`);
    else if (answered.has(question.id)) issues.push(`${questionLabel(question)} has a query and is also listed as unanswered: keep one.`);
    else unanswered.set(question.id, item.reason.trim());
  }

  const missing = list.filter((q) => !answered.has(q.id) && !unanswered.has(q.id));
  if (missing.length > 0) {
    issues.push(
      `${missing.length === 1 ? 'A question has' : `${missing.length} questions have`} no query yet: ${missing.slice(0, 5).map(questionLabel).join(' | ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''}. Write one for each, or list it under unanswered with the reason.`
    );
  }
  if (issues.length > 0) return { ok: false, issues };

  const warnings: string[] = [];
  let planned = kept;
  const named = kept.filter((k) => k.shape.unknown.length > 0);
  if (named.length > 0) {
    if (attempt < ADVISORY_REFUSALS) {
      const listed = named.slice(0, 4).map((k) => `"${k.question.id}": ${k.shape.unknown.slice(0, 2).join('; ')}`);
      return {
        ok: false,
        issues: [
          `${named.length === 1 ? 'A query names' : `${named.length} queries name`} something the model does not have, and would fail when it runs: ${listed.join(' | ')}. ${namesToUse(named)}`,
        ],
      };
    }
    // The advisor tried and could not close these: the questions are not answered, and the admin reads why.
    for (const k of named) unanswered.set(k.question.id, `The query written for it names something the model does not have: ${k.shape.unknown.slice(0, 2).join('; ')}.`);
    planned = kept.filter((k) => k.shape.unknown.length === 0);
    warnings.push(`${named.length === 1 ? 'One question was' : `${named.length} questions were`} left out (${idList(named.map((k) => k.question.id))}): the query written for ${named.length === 1 ? 'it names' : 'them name'} something the model does not have.`);
  }
  if (planned.length === 0) return { ok: false, issues: ['None of the queries can run on the model: write a query for at least one question, using only names from the outline.'] };

  const order = new Map(list.map((q, i) => [q.id, i]));
  planned = [...planned].sort((a, b) => (order.get(a.question.id) ?? 0) - (order.get(b.question.id) ?? 0));
  const directQuery = planned.filter((k) => k.pattern.tier === 'directquery').map((k) => k.question.id);
  if (directQuery.length > 0) {
    warnings.push(`Question${directQuery.length === 1 ? '' : 's'} ${idList(directQuery)} in the directquery tier can load the data source behind a DirectQuery table.`);
  }

  const weight = 1 / planned.length;
  return {
    ok: true,
    plan: {
      id: newPlanId(now),
      modelArtifactId: request.modelArtifactId.trim(),
      modelName: request.modelName,
      repeats: 1,
      patterns: planned.map((k) => ({
        id: k.question.id,
        tier: k.pattern.tier,
        description: k.question.text,
        dax: k.pattern.dax.trim(),
        weight,
        executions: 1,
        reach: k.reach,
        complexity: k.shape.complexity,
        shapes: k.shape.shapes,
        calcs: k.shape.calcs,
        why: k.shape.why,
        tables: k.shape.tables,
        measures: k.shape.measures,
      })),
      totalExecutions: planned.length,
      warnings,
      asked: null,
      origin: 'questions',
      questions: {
        asked: list.length,
        unanswered: list.filter((q) => unanswered.has(q.id)).map((q) => ({ id: q.id, text: q.text, reason: unanswered.get(q.id) ?? '' })),
      },
    },
  };
}

export function buildProbePlan(
  request: ProbePlanRequest,
  now: Date = new Date(),
  context: PlanContext = {}
): { ok: true; plan: ProbePlan } | { ok: false; issues: string[] } {
  const parsed = ProbePlanRequestSchema.safeParse(request);
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.map(String).join('.') || 'request'}: ${i.message}`) };
  }
  if (parsed.data.origin === 'questions') return buildQuestionsPlan(parsed.data, now, context);
  const { modelArtifactId, modelName, patterns, repeats } = parsed.data;
  const index = context.catalog ?? null;
  const attempt = context.attempt ?? 0;

  // What was asked for: the admin's own numbers win over what the advisor put in the request.
  const askedMix = context.settings ? context.settings.mix : parsed.data.complexityMix ? normalizeMix(parsed.data.complexityMix) : null;
  const askedQueries = context.settings?.queries ?? parsed.data.targetQueries ?? null;
  const totalExecutions = askedQueries ?? patterns.length * (repeats ?? 2);

  const issues: string[] = [];
  const ids = new Set<string>();
  const queries = new Map<string, string>();
  const candidates: Candidate[] = [];
  for (const pattern of patterns) {
    const label = `Pattern "${pattern.id}"`;
    if (pattern.id.trim() === '') issues.push('A pattern id is blank.');
    if (ids.has(pattern.id.toLowerCase())) issues.push(`${label}: the id is used more than once.`);
    ids.add(pattern.id.toLowerCase());

    const analysis = analyzeDax(pattern.dax);
    if (analysis.kind === 'invalid') {
      issues.push(`${label}: ${analysis.reason}`);
    } else if (analysis.kind === 'metadata') {
      issues.push(`${label}: ${METADATA_NEEDS_NO_PLAN}`);
    } else if (queries.has(analysis.key)) {
      issues.push(`${label}: same query as pattern "${queries.get(analysis.key)}".`);
    } else {
      queries.set(analysis.key, pattern.id);
      // A pattern that claims to be deep has to be: the agent is told at once, and fixes it before the admin is asked.
      const { tables, columns } = analysis.reach;
      if (pattern.tier === 'multi-dimension' && (tables < WIDE_TABLES || columns < WIDE_COLUMNS)) {
        issues.push(
          `${label} is in the multi-dimension tier but names only ${tables} ${tables === 1 ? 'table' : 'tables'} and ${columns} ${columns === 1 ? 'column' : 'columns'}: a multi-dimension query groups and filters by at least ${WIDE_TABLES} tables and ${WIDE_COLUMNS} columns. Rewrite it, or give it another tier.`
        );
      }
      candidates.push({ pattern, reach: analysis.reach, shape: shapeOf(pattern.dax, index) });
    }
  }
  if (totalExecutions > MAX_PROBE_EXECUTIONS) {
    issues.push(`The plan has ${totalExecutions} executions: at most ${MAX_PROBE_EXECUTIONS} are allowed.`);
  }
  if (issues.length > 0) return { ok: false, issues };

  // From here the checks advise: they send the advisor back to write a better plan, but only so many times.
  const advice: string[] = [];
  const warnings: string[] = [];
  let kept = candidates;

  const named = kept.filter((k) => k.shape.unknown.length > 0);
  if (named.length > 0) {
    const listed = named.slice(0, 4).map((k) => `"${k.pattern.id}": ${k.shape.unknown.slice(0, 2).join('; ')}`);
    advice.push(
      `${named.length === 1 ? 'A query names' : `${named.length} queries name`} something the model does not have, and would fail when it runs: ${listed.join(' | ')}. ${namesToUse(named)}`
    );
  }

  if (kept.length > totalExecutions) {
    advice.push(`The plan has ${kept.length} patterns but only ${totalExecutions} test queries: write at most ${totalExecutions} distinct queries (about half as many as test queries, so each runs twice).`);
  }

  if (askedMix) {
    const unwanted = kept.filter((k) => askedMix[k.shape.complexity] <= 0);
    if (unwanted.length > 0 && unwanted.length < kept.length) {
      warnings.push(`Left out ${unwanted.length} ${unwanted.length === 1 ? 'query' : 'queries'} (${idList(unwanted.map((k) => k.pattern.id))}): the mix asks for no ${[...new Set(unwanted.map((k) => k.shape.complexity))].join(' or ')} queries.`);
      kept = kept.filter((k) => askedMix[k.shape.complexity] > 0);
    } else if (unwanted.length > 0) {
      issues.push(`Every query is ${[...new Set(unwanted.map((k) => k.shape.complexity))].join(' or ')}, and the mix asks for none of those: write queries of the class the mix asks for (${COMPLEXITIES.filter((c) => askedMix[c] > 0).join(', ')}).`);
      return { ok: false, issues };
    }
  }

  const coverage = coverageOf(
    kept.map((k) => ({ id: k.pattern.id, shape: k.shape })),
    index,
    totalExecutions,
    askedMix
  );
  if (coverage.gaps.length > 0) advice.push(`The plan does not spread over the model yet. ${coverage.gaps.join(' ')}`);

  if (advice.length > 0 && attempt < ADVISORY_REFUSALS) return { ok: false, issues: advice };
  if (advice.length > 0) {
    // The advisor tried and could not close these: the admin reads them on the plan, and a query that names what the model lacks does not run.
    const failing = kept.filter((k) => k.shape.unknown.length > 0);
    if (failing.length > 0 && failing.length < kept.length) {
      warnings.push(`Left out ${failing.length} ${failing.length === 1 ? 'query' : 'queries'} (${idList(failing.map((k) => k.pattern.id))}) that name something the model does not have.`);
      kept = kept.filter((k) => k.shape.unknown.length === 0);
    }
    if (kept.length > totalExecutions) {
      const heaviest = [...kept].sort((a, b) => b.pattern.weight - a.pattern.weight).slice(0, totalExecutions);
      warnings.push(`Kept the ${totalExecutions} queries of the most weight out of ${kept.length}: that is all the test queries allow.`);
      kept = kept.filter((k) => heaviest.includes(k));
    }
    warnings.push(...advice.map((a) => `Not settled after ${attempt} tries: ${a}`));
  }

  const weights = planWeights(kept, askedMix);
  const weightSum = weights.reduce((sum, w) => sum + w, 0);
  const executions = allocateExecutions(weights, totalExecutions);

  const directQuery = kept.filter((k) => k.pattern.tier === 'directquery').map((k) => k.pattern.id);
  if (directQuery.length > 0) {
    warnings.push(
      `Pattern${directQuery.length === 1 ? '' : 's'} ${directQuery.map((id) => `"${id}"`).join(', ')} in the directquery tier can load the data source behind a DirectQuery table.`
    );
  }
  // The questions a data agent writes often group and filter by several tables: a plan of narrow queries measures a lighter workload.
  const widest = kept.reduce((top, k) => Math.max(top, k.reach.tables), 0);
  if (widest < WIDE_TABLES && (!askedMix || askedMix.complex > 0)) {
    warnings.push(
      `No query names ${WIDE_TABLES} tables or more (the widest names ${widest}). Questions asked through a data agent often group and filter by several tables, so the cost measured here may be low.`
    );
  }
  if (totalExecutions > MANY_EXECUTIONS) {
    warnings.push(`${totalExecutions} query executions will run (${kept.length} patterns). Each one uses capacity.`);
  }

  return {
    ok: true,
    plan: {
      id: newPlanId(now),
      modelArtifactId: modelArtifactId.trim(),
      modelName,
      repeats: Math.max(1, Math.round(totalExecutions / kept.length)),
      patterns: kept.map((k, i) => ({
        id: k.pattern.id,
        tier: k.pattern.tier,
        description: k.pattern.description,
        dax: k.pattern.dax.trim(),
        weight: weightSum > 0 ? weights[i] / weightSum : 1 / kept.length,
        executions: executions[i],
        reach: k.reach,
        complexity: k.shape.complexity,
        shapes: k.shape.shapes,
        calcs: k.shape.calcs,
        why: k.shape.why,
        tables: k.shape.tables,
        measures: k.shape.measures,
      })),
      totalExecutions,
      warnings,
      asked: askedQueries !== null || askedMix ? { queries: totalExecutions, mix: askedMix } : null,
      coverage,
    },
  };
}

export function planResult(plan: ProbePlan, approved: boolean, detail?: string): ProbePlanResult {
  const approvedText =
    plan.origin === 'questions'
      ? `Approved ${plan.totalExecutions} ${plan.totalExecutions === 1 ? 'question' : 'questions'}, one query each. Only these queries can run.`
      : `Approved ${plan.totalExecutions} query executions (${plan.patterns.length} patterns x ${plan.repeats}). Only these queries can run.`;
  return {
    planId: plan.id,
    approved,
    approvedPatternIds: approved ? plan.patterns.map((p) => p.id) : [],
    approvedExecutions: approved ? plan.totalExecutions : 0,
    detail: detail ?? (approved ? approvedText : 'The admin did not approve the probe plan. No probe queries will run.'),
  };
}

/* ----------------------------------------------------------------------------------------- *
 * Gate
 * ----------------------------------------------------------------------------------------- */

export interface ProbeExecution {
  patternId: string;
  tier: QueryTier;
  /** ISO 8601 UTC. */
  startedAt: string;
  endedAt: string | null;
  ok: boolean | null;
}

export type GateDecision =
  | { approve: true; kind: 'metadata' }
  | { approve: true; kind: 'probe'; patternIds: string[] }
  | { approve: false; reason: string };

const deny = (reason: string): GateDecision => ({ approve: false, reason });
const KNOWN_ARGUMENTS = new Set(['artifactId', 'daxQueries', 'maxRows']);
const sameArtifact = (a: unknown, b: string) => typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Decides the ExecuteQuery approval requests. Metadata reads pass freely. A probe passes only when
 * it is one of the queries of the plan the admin approved, with budget left, on the planned model.
 * `check` has no side effects: the loop calls `record` after it runs an approved probe call.
 */
export class ProbeGate {
  private plan: ProbePlan | null = null;
  private patternsByKey = new Map<string, ApprovedPattern>();
  private log: ProbeExecution[] = [];

  constructor(plan?: ProbePlan | null) {
    if (plan) this.setPlan(plan);
  }

  /** Approving the same plan again keeps its history, so it cannot be used to refill the budget. */
  setPlan(plan: ProbePlan): void {
    if (this.plan?.id !== plan.id) this.log = [];
    const copy: ProbePlan = { ...plan, patterns: plan.patterns.map((p) => ({ ...p })), warnings: [...plan.warnings] };
    this.plan = copy;
    this.patternsByKey = new Map();
    for (const pattern of copy.patterns) {
      const analysis = analyzeDax(pattern.dax);
      if (analysis.kind !== 'invalid' && !this.patternsByKey.has(analysis.key)) this.patternsByKey.set(analysis.key, pattern);
    }
  }

  check(args: { artifactId?: unknown; daxQueries?: unknown; maxRows?: unknown }): GateDecision {
    if (typeof args !== 'object' || args === null) return deny('Send artifactId, daxQueries and maxRows');
    const unexpected = Object.keys(args).find((key) => !KNOWN_ARGUMENTS.has(key));
    if (unexpected !== undefined) return deny(`Unexpected argument "${unexpected}": send only artifactId, daxQueries and maxRows`);

    const { daxQueries, maxRows } = args;
    // Array.from turns holes of a sparse array into undefined, which the string check then refuses.
    const queries = Array.isArray(daxQueries) ? Array.from(daxQueries as unknown[]) : null;
    if (queries === null || queries.length < 1 || queries.length > MAX_QUERIES_PER_CALL || !queries.every((q) => typeof q === 'string')) {
      return deny(`daxQueries must be 1 to ${MAX_QUERIES_PER_CALL} query strings`);
    }

    const analyses = (queries as string[]).map(analyzeDax);
    const invalid = analyses.find((a) => a.kind === 'invalid');
    if (invalid) return deny(`Invalid query: ${invalid.reason}`);

    const metadata = analyses.filter((a) => a.kind === 'metadata').length;
    if (metadata === analyses.length) return { approve: true, kind: 'metadata' };
    if (metadata > 0) return deny('Mixed metadata and probe queries: send them separately');

    const plan = this.plan;
    if (!plan) return deny('No probe plan has been approved');
    if (!sameArtifact(args.artifactId, plan.modelArtifactId)) return deny('Different semantic model');

    const matched = analyses.map((a) => this.patternsByKey.get(a.key));
    const patterns = matched.filter((p): p is ApprovedPattern => p !== undefined);
    if (patterns.length !== matched.length) return deny('Not part of the approved probe plan');

    const wanted = new Map<string, number>();
    for (const p of patterns) wanted.set(p.id, (wanted.get(p.id) ?? 0) + 1);
    for (const [id, count] of wanted) {
      const pattern = patterns.find((p) => p.id === id);
      if (count > (pattern?.executions ?? 0) - this.used(id)) return deny('Probe budget used up');
    }
    if (patterns.length > this.remaining()) return deny('Probe budget used up');

    if (typeof maxRows !== 'number' || !Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_PROBE_ROWS) {
      return deny(`Set maxRows to ${MAX_PROBE_ROWS} or less`);
    }
    return { approve: true, kind: 'probe', patternIds: patterns.map((p) => p.id) };
  }

  /** Reserves budget for an approved probe call and stores one open execution per query. */
  record(patternIds: string[], startedAt: Date): void {
    if (!this.plan) return;
    const started = validDate(startedAt).toISOString();
    for (const id of patternIds) {
      const pattern = this.plan.patterns.find((p) => p.id === id);
      if (pattern) this.log.push({ patternId: id, tier: pattern.tier, startedAt: started, endedAt: null, ok: null });
    }
  }

  /** Closes the oldest open execution of each pattern. A failed query still counts against the budget. */
  complete(patternIds: string[], endedAt: Date, ok: boolean): void {
    const ended = validDate(endedAt);
    for (const id of patternIds) {
      const open = this.log.find((e) => e.patternId === id && e.endedAt === null);
      if (!open) continue;
      const started = new Date(open.startedAt);
      open.endedAt = (ended < started ? started : ended).toISOString();
      open.ok = ok;
    }
  }

  executions(): ProbeExecution[] {
    return this.log.map((e) => ({ ...e }));
  }

  /** Executions left in the plan, 0 when there is no plan. */
  remaining(): number {
    return this.plan ? Math.max(0, this.plan.totalExecutions - this.log.length) : 0;
  }

  private used(patternId: string): number {
    return this.log.filter((e) => e.patternId === patternId).length;
  }
}

function validDate(date: Date): Date {
  return Number.isFinite(date.getTime()) ? date : new Date();
}
