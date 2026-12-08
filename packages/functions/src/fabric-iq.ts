/**
 * Bridge to the Fabric IQ MCP server (read-only semantic model tools) for the advisor.
 * The browser asks for one tool call at a time; this function runs it as the app identity and returns the text.
 * Only the tools the advisor needs are allowed, each with the arguments the advisor sends and no others (a search
 * always lists semantic models), and ExecuteQuery is capped here as a second line of defense (the browser applies
 * the admin-approved probe plan before it ever calls this). DatasetProperties is the one call that does not go to
 * the MCP server: it reads the row-level security flags of a model from Power BI, because no DAX function shows
 * roles to anyone but a model admin.
 *
 * The function runs as the app owner, so every signed-in user of the app reaches whatever the owner can read, and
 * the browser cannot be trusted with what comes back: it is decided here. ExecuteQuery gives the rows of a query only
 * when the query is one of the metadata reads of the app's own model inspection (`isMetadataOnlyDax`); for every
 * other query it gives the number of rows and the column names and no text of the engine (a query that fails is
 * `QUERY_FAILED`, because the engine words its errors with the values of the query), whatever `summaryOnly` says.
 * A model allow-list (the ALLOWED_MODEL_IDS secret) narrows which models can be read at all.
 */
import { isMetadataOnlyDax } from '@rayfin-app/shared';

export interface FabricIqRequest {
  /** DiscoverArtifacts, ResolveFabricItem, GetSemanticModelSchema, ValueSearch or ExecuteQuery (MCP), or DatasetProperties (Power BI REST). */
  tool: string;
  /** Tool arguments as a JSON object string. */
  argsJson: string;
  /**
   * ExecuteQuery only: answer with the number of rows and the column names for every query, the metadata reads of the app
   * included. It can only narrow an answer: the function gives no rows for any other query whatever this says.
   */
  summaryOnly?: boolean;
}

export interface FabricIqResult {
  ok: boolean;
  /** Empty when ok. no-permission, rate_limited, bad_request, tool_error, unavailable. */
  code: string;
  message: string;
  /** The text content parts of the tool result, joined with a newline. */
  text: string;
  /** True when the text was cut at the size limit. */
  truncated: boolean;
}

/** Which semantic models the app may read. `null` means every model the app owner can read; an empty set means none. */
export interface FabricIqPolicy {
  allowedArtifactIds: ReadonlySet<string> | null;
}

export const OPEN_POLICY: FabricIqPolicy = { allowedArtifactIds: null };

const MCP_URL = 'https://api.fabric.microsoft.com/v1/mcp/fabriciq';
const POWER_BI_API = 'https://api.powerbi.com/v1.0/myorg';

/**
 * The tools the advisor needs, with the arguments each takes from the browser: the ones the advisor sends and no others.
 * The MCP tools take more (a search can list reports, a value search can be scoped, a schema can be queried): what the
 * browser adds is refused, and what goes to the tool is built from these names alone (see `toolArguments`), so a caller
 * cannot widen what is listed or read. DatasetProperties is not an MCP tool: it is one Power BI REST read of the two
 * row-level security flags of a model.
 */
const TOOL_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  DiscoverArtifacts: ['searchQuery', 'artifactTypes', 'maxResults'],
  ResolveFabricItem: ['fabricItemId'],
  GetSemanticModelSchema: ['artifactId'],
  ValueSearch: ['artifactId', 'searchTerms'],
  ExecuteQuery: ['artifactId', 'daxQueries', 'maxRows'],
  DatasetProperties: ['artifactId', 'workspaceId'],
};
const ALLOWED_TOOLS = new Set(Object.keys(TOOL_ARGUMENTS));
const MAX_TEXT_CHARS = 400_000;
const TIMEOUT_MS = 120_000;
const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function fail(code: string, message: string): FabricIqResult {
  return { ok: false, code, message, text: '', truncated: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What a shell or an editor can leave around an id: white space (a byte order mark counts as white space here),
 * straight quotes and apostrophes, and the curly and low quotes (U+2018 to U+201F). `echo "<id>,<id>"` in cmd.exe stores
 * its quotes, so the first and the last id of a list arrive as `"<id>` and `<id>"`.
 */
const AROUND_AN_ID = /^[\s"'\u2018-\u201f]+|[\s"'\u2018-\u201f]+$/g;

/**
 * Model ids from a comma, semicolon or white space separated list, in lower case.
 *
 * Null (no list, so every model) only when the value is missing, empty or white space. A value that holds anything
 * else is a list, and the list never gets wider than what it says: a token that is not a model id (a typo, a stray
 * word) allows nothing and is left out, and a value with no model id at all is an empty list, which allows no model.
 * The way to lift the limit is to delete the secret.
 */
export function parseAllowList(text: string | null | undefined): ReadonlySet<string> | null {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const ids = text
    .split(/[\s,;]+/)
    .map((part) => part.replace(AROUND_AN_ID, ''))
    .filter((part) => GUID.test(part))
    .map((part) => part.toLowerCase());
  return new Set(ids);
}

const NOT_ALLOWED = 'This semantic model is not on the list of models the app may read.';

/** Returns an error message, or null when the call may proceed. */
export function checkArguments(tool: string, args: Record<string, unknown>, policy: FabricIqPolicy = OPEN_POLICY): string | null {
  if (!ALLOWED_TOOLS.has(tool)) return `The tool ${tool} is not available.`;
  const unexpected = Object.keys(args).find((name) => !TOOL_ARGUMENTS[tool].includes(name));
  if (unexpected !== undefined) return `${tool} does not take the argument "${unexpected.slice(0, 40)}".`;
  const allowed = policy.allowedArtifactIds;
  if (tool === 'ResolveFabricItem') {
    const id = args.fabricItemId;
    if (allowed === null) return typeof id === 'string' && id.length > 0 && id.length <= 2_000 ? null : 'fabricItemId is required.';
    if (typeof id !== 'string' || !GUID.test(id)) return 'Use the item id (a GUID) to resolve an item.';
    return allowed.has(id.toLowerCase()) ? null : NOT_ALLOWED;
  }
  if (tool === 'DiscoverArtifacts') {
    if (typeof args.searchQuery !== 'string' || args.searchQuery.length === 0 || args.searchQuery.length > 200) {
      return 'searchQuery is required (up to 200 characters).';
    }
    const limit = args.maxResults;
    if (limit !== undefined && !(typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 50)) {
      return 'maxResults must be a whole number from 1 to 50.';
    }
    return null;
  }
  if (typeof args.artifactId !== 'string' || !GUID.test(args.artifactId)) return 'artifactId must be a GUID.';
  if (allowed !== null && !allowed.has(args.artifactId.toLowerCase())) return NOT_ALLOWED;
  if (tool === 'DatasetProperties' && (typeof args.workspaceId !== 'string' || !GUID.test(args.workspaceId))) {
    return 'workspaceId must be a GUID.';
  }
  if (tool === 'ValueSearch') {
    const terms = args.searchTerms;
    if (!Array.isArray(terms) || terms.length === 0 || terms.length > 20 || !terms.every((t) => typeof t === 'string' && t.length > 0 && t.length <= 200)) {
      return 'searchTerms needs 1 to 20 terms of up to 200 characters.';
    }
  }
  if (tool === 'ExecuteQuery') {
    const queries = args.daxQueries;
    if (!Array.isArray(queries) || queries.length === 0 || queries.length > 4) return 'daxQueries needs 1 to 4 queries.';
    if (!queries.every((q) => typeof q === 'string' && q.length > 0 && q.length <= 4_000)) {
      return 'Each query must be a string of up to 4,000 characters.';
    }
    const maxRows = args.maxRows;
    if (typeof maxRows !== 'number' || !Number.isFinite(maxRows) || maxRows < 1 || maxRows > 100) {
      return 'maxRows must be a number from 1 to 100.';
    }
  }
  return null;
}

/** The arguments that go to a tool whose call `checkArguments` accepted: the ones it takes, and the search always for semantic models. */
export function toolArguments(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const forwarded: Record<string, unknown> = {};
  for (const name of TOOL_ARGUMENTS[tool] ?? []) {
    if (Object.hasOwn(args, name) && args[name] !== undefined) forwarded[name] = args[name];
  }
  if (tool === 'DiscoverArtifacts') forwarded.artifactTypes = ['SemanticModel'];
  return forwarded;
}

/**
 * What a query that reads data gets back in place of the message of the engine, whenever it fails or answers with
 * something that is not a table (or the CSV text of one). The engine words its errors with the values of the query (a
 * type error quotes the cells that CONCATENATEX packed into one value), so no text of the engine can go back for such a
 * query. It starts the way the engine's own errors do, "DAX query ... failed", which is how the app reads a failed query.
 */
export const QUERY_FAILED = 'DAX query failed. The app does not return the details of a failed query that reads data.';

/**
 * A result of more than about 10,000 characters does not come as a table: the tool puts its rows in `executionResult` as
 * one text, `Query Results:`, a line break, the header and the records as CSV, then a note that the CSV is also a
 * resource of the answer (a second content item, with no text). The query ran all the same.
 */
const CSV_HEADING = 'Query Results:';
const CSV_NOTE = '[The dataset is also available';

/**
 * The CSV text without the note about the CSV resource at its end and the one line break before it (the tool ends the
 * last record with a line break, then adds a blank line, then the note). A search from the end, so a cell cannot make it slow.
 */
function withoutCsvNote(csv: string): string {
  const at = csv.lastIndexOf(CSV_NOTE);
  if (at < 0 || !/^[^\]]*\]\s*$/.test(csv.slice(at))) return csv;
  return csv.slice(0, at).replace(/\r?\n$/, '');
}

/**
 * `{ rows, columns }` for the CSV text of a result: the names in the header and the records after it. A quoted cell can
 * hold commas, line breaks and doubled quotes, so records are counted outside quotes; a quote opens a quoted cell only at
 * the start of a cell. Only the header is kept, never a cell, and a header that holds a line break is not a header (a
 * quote that is never closed would make the rows that follow one name): null, like any text that is not such a result.
 */
function summaryOfCsv(text: string): string | null {
  if (!text.startsWith(CSV_HEADING)) return null;
  const csv = withoutCsvNote(text.slice(CSV_HEADING.length)).replace(/^\r?\n/, '');
  const columns: string[] = [];
  let field = '';
  let atStart = true;
  let quoted = false;
  let records = 0;
  let open = false;
  for (let index = 0; index < csv.length; index++) {
    const char = csv[index];
    const inHeader = records === 0;
    open = true;
    if (quoted) {
      if (char !== '"') field += inHeader ? char : '';
      else if (csv[index + 1] === '"') {
        field += inHeader ? '"' : '';
        index++;
      } else quoted = false;
    } else if (char === '"' && atStart) {
      quoted = true;
      atStart = false;
    } else if (char === ',' || char === '\n' || char === '\r') {
      if (inHeader) columns.push(field);
      field = '';
      atStart = true;
      if (char !== ',') {
        if (char === '\r' && csv[index + 1] === '\n') index++;
        records++;
        open = false;
      }
    } else {
      field += inHeader ? char : '';
      atStart = false;
    }
  }
  if (open) {
    if (records === 0) columns.push(field);
    records++;
  }
  const names = columns.filter(Boolean);
  return records === 0 || names.length === 0 || names.some((name) => /[\r\n]/.test(name)) ? null : JSON.stringify({ rows: records - 1, columns: names });
}

/** `{ rows, columns }` for the first table of one answer document, or null when the document is not an answer in the shape of the tool. */
function summaryOfAnswer(document: unknown): string | null {
  const result = isRecord(document) ? document.executionResult : undefined;
  if (typeof result === 'string') return summaryOfCsv(result);
  const tables = isRecord(result) ? result.tables : undefined;
  if (!Array.isArray(tables) || tables.length === 0 || !isRecord(tables[0])) return null;
  const table = tables[0];
  const columns = Array.isArray(table.columns)
    ? table.columns.map((column) => (isRecord(column) && typeof column.name === 'string' ? column.name : '')).filter(Boolean)
    : [];
  return JSON.stringify({ rows: Array.isArray(table.rows) ? table.rows.length : 0, columns });
}

function parseOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Most lines of a part that are parsed as an answer: one for each query of a call, and a call has at most 4 (`checkArguments`). */
const MAX_ANSWER_LINES = 32;

/**
 * What goes back of one part of the answer of a query that reads data: `{ rows, columns }` for the answer in it (the
 * whole part, or each line of it that is one: the engine answers one line for each query), and for anything else the
 * text {@link QUERY_FAILED}, once for the lines in a row. Nothing of the engine's text goes back: not the message of an
 * error, not its suggestions, not an error document of the tool, not an answer that is cut or of another shape. A
 * number of rows and the names of the columns are all that is passed on of an answer.
 */
export function summarizeExecution(part: string): string {
  const whole = summaryOfAnswer(parseOrNull(part));
  if (whole !== null) return whole;
  const replies: string[] = [];
  let parsed = 0;
  for (const line of part.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    // The engine answers one line for each query and a call has at most 4, so a part with more lines that look like an
    // answer is not one: they are not parsed (a part of a million `{x}` lines would cost a million failed parses).
    const reply = (line.trimStart().startsWith('{') && ++parsed <= MAX_ANSWER_LINES ? summaryOfAnswer(parseOrNull(line)) : null) ?? QUERY_FAILED;
    if (reply !== QUERY_FAILED || replies.at(-1) !== QUERY_FAILED) replies.push(reply);
  }
  return replies.length > 0 ? replies.join('\n') : QUERY_FAILED;
}

/**
 * Whether what the engine says of an ExecuteQuery may go back as it is, its rows and its errors alike: every query of
 * the call is one of the metadata reads of the app and the browser did not ask for a summary. One query that is not
 * makes every answer of the call a summary: the content items of an answer are not known to come one for each query, in
 * order (the engine adds its suggestions, an item can be empty), so the answer of a query that reads the data must never
 * be taken for the answer of a metadata read. The app never mixes the two in one call.
 */
function returnsEngineAnswer(queries: readonly string[], summaryOnly: boolean): boolean {
  return !summaryOnly && queries.every((query) => isMetadataOnlyDax(query));
}

/** Keeps only the allowed models of a DiscoverArtifacts answer. Null when the answer cannot be read. */
export function filterDiscovered(part: string, allowed: ReadonlySet<string>): string | null {
  try {
    const parsed: unknown = JSON.parse(part);
    if (!isRecord(parsed) || !Array.isArray(parsed.artifacts)) return null;
    const artifacts = parsed.artifacts.filter(
      (artifact) => isRecord(artifact) && typeof artifact.ArtifactId === 'string' && allowed.has(artifact.ArtifactId.toLowerCase())
    );
    return JSON.stringify({ ...parsed, totalResults: artifacts.length, artifacts });
  } catch {
    return null;
  }
}

interface RpcResponse {
  result?: { content?: { type?: string; text?: string }[]; isError?: boolean };
  error?: { message?: string };
}

function parseRpc(body: string): RpcResponse {
  const dataLine = body.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : body) as RpcResponse;
}

async function rpc(
  doFetch: typeof fetch,
  token: string,
  session: string | null,
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<{ status: number; session: string | null; body: string }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (session) headers['Mcp-Session-Id'] = session;
  const response = await doFetch(MCP_URL, { method: 'POST', headers, body: JSON.stringify(payload), signal });
  return {
    status: response.status,
    session: response.headers.get('mcp-session-id') ?? session,
    body: await response.text(),
  };
}

function httpFailure(status: number, what = 'Fabric IQ'): FabricIqResult {
  if (status === 401 || status === 403) {
    return fail('no-permission', `The app identity cannot use ${what} (permission missing or token not accepted).`);
  }
  if (status === 429) return fail('rate_limited', `${what} is busy. Try again in a few seconds.`);
  return fail('unavailable', `${what} returned ${status}.`);
}

/**
 * What Power BI says about a model, cut down to the two security flags (`isEffectiveIdentityRolesRequired` is true
 * when the model defines row-level security roles). The rest of the answer names the model's owner and data
 * sources, so it never leaves this function. Runs as the app owner, like every other call of this bridge.
 */
async function callDatasetProperties(args: Record<string, unknown>, token: string, doFetch: typeof fetch): Promise<FabricIqResult> {
  const what = 'Power BI';
  try {
    const response = await doFetch(`${POWER_BI_API}/groups/${String(args.workspaceId)}/datasets/${String(args.artifactId)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 404) return fail('not-found', 'Power BI does not list this model in that workspace.');
    if (!response.ok) return httpFailure(response.status, what);
    const body: unknown = await response.json();
    if (!isRecord(body)) return fail('tool_error', 'Power BI answered with something the app could not read.');
    const flag = (key: string) => (typeof body[key] === 'boolean' ? body[key] : null);
    const text = JSON.stringify({
      isEffectiveIdentityRolesRequired: flag('isEffectiveIdentityRolesRequired'),
      isEffectiveIdentityRequired: flag('isEffectiveIdentityRequired'),
    });
    console.log(JSON.stringify({ evt: 'fabricIq', tool: 'DatasetProperties', chars: text.length, truncated: false }));
    return { ok: true, code: '', message: '', text, truncated: false };
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return fail('unavailable', 'Power BI took too long to answer.');
    }
    console.error('fabricIq failed', error instanceof Error ? error.name : 'unknown');
    return fail('unavailable', 'Power BI could not be reached.');
  }
}

export async function callFabricIq(
  request: FabricIqRequest,
  token: string,
  doFetch: typeof fetch = fetch,
  policy: FabricIqPolicy = OPEN_POLICY
): Promise<FabricIqResult> {
  let args: unknown;
  try {
    args = JSON.parse(typeof request?.argsJson === 'string' ? request.argsJson : '{}');
  } catch {
    return fail('bad_request', 'argsJson is not valid JSON.');
  }
  if (!isRecord(args)) return fail('bad_request', 'argsJson must be a JSON object.');
  const tool = typeof request?.tool === 'string' ? request.tool : '';
  const problem = checkArguments(tool, args, policy);
  if (problem) return fail('bad_request', problem);
  if (tool === 'DatasetProperties') return callDatasetProperties(args, token, doFetch);

  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const init = await rpc(
      doFetch,
      token,
      null,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'ai-cu-planner', version: '1.0' } },
      },
      signal
    );
    if (init.status < 200 || init.status >= 300) return httpFailure(init.status);
    await rpc(doFetch, token, init.session, { jsonrpc: '2.0', method: 'notifications/initialized' }, signal);

    const called = await rpc(
      doFetch,
      token,
      init.session,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: toolArguments(tool, args) } },
      signal
    );
    if (called.status < 200 || called.status >= 300) return httpFailure(called.status);

    const parsed = parseRpc(called.body);
    const raw = tool !== 'ExecuteQuery' || returnsEngineAnswer(args.daxQueries as string[], request.summaryOnly === true);
    if (parsed.error) {
      const message = (parsed.error.message ?? 'Fabric IQ reported an error.').slice(0, 300);
      return fail('tool_error', raw ? message : QUERY_FAILED);
    }
    let parts = (parsed.result?.content ?? [])
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter((part) => part.length > 0);
    if (parsed.result?.isError) {
      const message = parts.join('\n').slice(0, 300) || 'The tool reported an error.';
      return fail('tool_error', raw ? message : QUERY_FAILED);
    }

    if (tool === 'ExecuteQuery' && !raw) parts = parts.map(summarizeExecution);
    if (tool === 'DiscoverArtifacts' && policy.allowedArtifactIds !== null) {
      const allowed = policy.allowedArtifactIds;
      const filtered = parts.map((part) => filterDiscovered(part, allowed));
      if (filtered.some((part) => part === null)) return fail('tool_error', 'The search answer could not be read.');
      parts = filtered as string[];
    }

    const text = parts.join('\n');
    const truncated = text.length > MAX_TEXT_CHARS;
    console.log(JSON.stringify({ evt: 'fabricIq', tool, chars: text.length, truncated }));
    return { ok: true, code: '', message: '', text: truncated ? text.slice(0, MAX_TEXT_CHARS) : text, truncated };
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return fail('unavailable', 'Fabric IQ took too long to answer.');
    }
    console.error('fabricIq failed', error instanceof Error ? error.name : 'unknown');
    return fail('unavailable', 'Fabric IQ could not be reached.');
  }
}
