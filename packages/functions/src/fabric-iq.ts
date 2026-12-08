/**
 * Bridge to the Fabric IQ MCP server (read-only semantic model tools) for the advisor.
 * The browser asks for one tool call at a time; this function runs it as the app identity and returns the text.
 * Only the tools the advisor needs are allowed, and ExecuteQuery is capped here as a second line of defense
 * (the browser applies the admin-approved probe plan before it ever calls this). DatasetProperties is the one
 * call that does not go to the MCP server: it reads the row-level security flags of a model from Power BI,
 * because no DAX function shows roles to anyone but a model admin.
 *
 * The function runs as the app owner, so every signed-in user of the app reaches whatever the owner can read.
 * Two optional guards narrow that: a model allow-list (the ALLOWED_MODEL_IDS secret) and `summaryOnly`, which
 * makes a query return row counts and column names instead of data.
 */

export interface FabricIqRequest {
  /** DiscoverArtifacts, ResolveFabricItem, GetSemanticModelSchema, ValueSearch or ExecuteQuery (MCP), or DatasetProperties (Power BI REST). */
  tool: string;
  /** Tool arguments as a JSON object string. */
  argsJson: string;
  /** ExecuteQuery only: return the number of rows and the column names, never the rows. */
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
/** The MCP tools, plus DatasetProperties: one Power BI REST read of the two row-level security flags of a model. */
const ALLOWED_TOOLS = new Set([
  'DiscoverArtifacts',
  'ResolveFabricItem',
  'GetSemanticModelSchema',
  'ValueSearch',
  'ExecuteQuery',
  'DatasetProperties',
]);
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
  const allowed = policy.allowedArtifactIds;
  if (tool === 'ResolveFabricItem') {
    if (allowed === null) return null;
    const id = args.fabricItemId;
    if (typeof id !== 'string' || !GUID.test(id)) return 'Use the item id (a GUID) to resolve an item.';
    return allowed.has(id.toLowerCase()) ? null : NOT_ALLOWED;
  }
  if (tool === 'DiscoverArtifacts') {
    return typeof args.searchQuery === 'string' && args.searchQuery.length > 0 && args.searchQuery.length <= 200
      ? null
      : 'searchQuery is required (up to 200 characters).';
  }
  if (typeof args.artifactId !== 'string' || !GUID.test(args.artifactId)) return 'artifactId must be a GUID.';
  if (allowed !== null && !allowed.has(args.artifactId.toLowerCase())) return NOT_ALLOWED;
  if (tool === 'DatasetProperties' && (typeof args.workspaceId !== 'string' || !GUID.test(args.workspaceId))) {
    return 'workspaceId must be a GUID.';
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

/** One query result as `{ rows, columns }`. A failed query keeps its (short) error text. */
export function summarizeExecution(part: string): string {
  try {
    const parsed: unknown = JSON.parse(part);
    const tables = isRecord(parsed) && isRecord(parsed.executionResult) ? parsed.executionResult.tables : undefined;
    if (Array.isArray(tables) && tables.length > 0 && isRecord(tables[0])) {
      const table = tables[0];
      const columns = Array.isArray(table.columns)
        ? table.columns.map((column) => (isRecord(column) && typeof column.name === 'string' ? column.name : '')).filter(Boolean)
        : [];
      return JSON.stringify({ rows: Array.isArray(table.rows) ? table.rows.length : 0, columns });
    }
  } catch {
    // Not JSON: an error message from the engine.
  }
  return part.slice(0, 300);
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
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } },
      signal
    );
    if (called.status < 200 || called.status >= 300) return httpFailure(called.status);

    const parsed = parseRpc(called.body);
    if (parsed.error) return fail('tool_error', (parsed.error.message ?? 'Fabric IQ reported an error.').slice(0, 300));
    let parts = (parsed.result?.content ?? [])
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter((part) => part.length > 0);
    if (parsed.result?.isError) return fail('tool_error', parts.join('\n').slice(0, 300) || 'The tool reported an error.');

    if (tool === 'ExecuteQuery' && request.summaryOnly === true) parts = parts.map(summarizeExecution);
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
