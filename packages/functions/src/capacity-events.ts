/**
 * Bridge to the Capacity Utilization KQL database of the Fabric Platform Monitoring accelerator, for the test queries
 * of the planner. After the planner ran its test queries on a model, the browser asks for the operations of that model
 * between two moments (each query's own cost); this function signs in as a service principal, runs the one fixed
 * query (written in the shared package, from a model id that is a GUID and moments that are checked: real, at most six
 * hours apart, and recent, since it is the cost of queries that just ran and not the history of a model) and returns the
 * listed operations.
 *
 * Why a service principal and not the app's own token: Rayfin 2.0.0 documents a custom audience for the KQL service,
 * but the deployed platform refuses it unless the app runs as its own identity
 * (GenericConnectionCustomAudienceRequiresItemIdentity), and that would change who every other server call runs as.
 * The principal is created for this read only and needs nothing but the Viewer role on the one database.
 *
 * The cluster, the database and the principal are fixed here, from five secrets, and never come from the browser:
 * the token the principal gets for the KQL service is good for every Kusto cluster it can read, so it must only go to
 * the one the admin named, and the client secret never leaves this function. Every signed-in user of the app reads
 * what the principal can; the allow-list (the ALLOWED_MODEL_IDS secret, shared with the Fabric IQ bridge) says which
 * models: a list, every model, or none while it is not set.
 */
import {
  MAX_OPERATIONS_LEAD_MS,
  MAX_OPERATIONS_LOOKBACK_MS,
  MAX_OPERATIONS_ROWS,
  MAX_OPERATIONS_SPAN_MS,
  OPERATIONS_COLUMNS,
  isModelGuid,
  operationsQuery,
  operationsWindowProblem,
  type OperationsWindowProblem,
} from '@rayfin-app/shared';

import { NOT_ALLOWED_MESSAGE, NOT_CONFIGURED_MESSAGE, allows, type AllowList } from './allow-list.js';

/**
 * Why a read of the database failed. The codes: not-configured (the app is not connected to an accelerator, or its
 * allow-list is not set: the message says which), bad-request, not-allowed, no-token, no-permission, not-found,
 * query-error, busy, timeout, unavailable.
 */
interface Failure {
  code: string;
  message: string;
  /** The KQL database that was read, by name. Empty when the app is not connected. */
  database: string;
}

/** What the planner asks for after its test queries ran: the operations of one model between two moments. */
export interface CapacityEventOperationsRequest {
  /** The semantic model's id (a GUID). */
  model: string;
  /** The window, as UTC moments like `2026-11-18T13:21:07Z`: at most six hours apart, starting at most 24 hours ago and ending at most 5 minutes from now. */
  fromUtc: string;
  toUtc: string;
}

/** One query the capacity ran, as the accelerator recorded it. */
export interface EventOperation {
  startUtc: string;
  durationMs: number;
  /** What the operation cost, in CU seconds. */
  cuSeconds: number;
  /** How long throttling delayed it, in milliseconds. */
  delayMs: number;
}

export interface CapacityEventOperationsResult {
  ok: boolean;
  /** Empty when ok. The codes of {@link Failure}. A window with no operation in it is ok, with none listed. */
  code: string;
  message: string;
  operations: EventOperation[];
  /** True when the window held more operations than one read returns: the oldest are listed. */
  truncated: boolean;
  database: string;
}

export interface CapacityEventsStatus {
  /** True when the app has everything it needs to read the accelerator: the database and the service principal. */
  configured: boolean;
  /** The KQL database the app reads, by name. Empty when it is not connected. */
  database: string;
  /** Why the settings are not usable, when something is set but wrong or missing. Empty otherwise. */
  message: string;
  /** The clock of the function host (milliseconds since 1970, UTC) when it answered: the app compares it with its own to find how far the browser's clock is from Azure's. */
  serverTimeMs: number;
}

/** Where the app is connected: the KQL database's query address and its name. */
export interface CapacityEventsTarget {
  queryUri: string;
  database: string;
}

/** The service principal the function signs in as. The secret is never returned, logged or sent anywhere but Microsoft Entra. */
export interface CapacityEventsCredential {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

export interface CapacityEventsSettings {
  target: CapacityEventsTarget;
  credential: CapacityEventsCredential;
}

/** The secrets that connect the app to the accelerator, by role. All five are needed; none is declared in rayfin.yml until set. */
export const SETTING_NAMES = {
  queryUri: 'CAPACITY_EVENTS_QUERY_URI',
  database: 'CAPACITY_EVENTS_DATABASE',
  tenantId: 'CAPACITY_EVENTS_TENANT_ID',
  clientId: 'CAPACITY_EVENTS_CLIENT_ID',
  clientSecret: 'CAPACITY_EVENTS_CLIENT_SECRET',
} as const;

export type SettingValues = { [K in keyof typeof SETTING_NAMES]?: string | null };

export const QUERY_URI_SECRET = SETTING_NAMES.queryUri;
export const DATABASE_SECRET = SETTING_NAMES.database;

/** The scope of the token the service principal asks Microsoft Entra for: the KQL service itself. */
export const KUSTO_SCOPE = 'https://kusto.kusto.windows.net/.default';
const AUTHORITY = 'https://login.microsoftonline.com';

const TIMEOUT_MS = 100_000;
const SIGN_IN_TIMEOUT_MS = 20_000;
const SERVER_TIMEOUT = '00:01:30';
const MAX_BODY_CHARS = 200_000;
const MAX_MESSAGE_CHARS = 240;
/** The query address of a Fabric KQL database, like https://trd-0abc.z7.kusto.fabric.microsoft.com: no path, no port, no credentials. */
const QUERY_URI = /^https:\/\/[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*\.kusto\.fabric\.microsoft\.com\/?$/i;
const DATABASE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,127}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What Microsoft Entra issues as a client secret (printable characters, no spaces); the value, not its id. */
const CLIENT_SECRET = /^[\x21-\x7e]{8,256}$/;

function fail(code: string, message: string, database = ''): Failure {
  return { code, message, database };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Where the app is connected, from the two settings that name the database; or why it is not. A setting that is
 * present but wrong is reported, so the admin fixes it instead of wondering why nothing is read.
 */
export function readTarget(queryUri: string | null | undefined, database: string | null | undefined): { target: CapacityEventsTarget | null; message: string } {
  const uri = typeof queryUri === 'string' ? queryUri.trim() : '';
  const name = typeof database === 'string' ? database.trim() : '';
  if (uri === '' && name === '') return { target: null, message: '' };
  if (uri === '' || name === '') {
    return { target: null, message: `Set both ${QUERY_URI_SECRET} and ${DATABASE_SECRET}: only one of them is set.` };
  }
  if (!QUERY_URI.test(uri)) {
    return { target: null, message: `${QUERY_URI_SECRET} is not the query address of a Fabric KQL database (it looks like https://<name>.<zone>.kusto.fabric.microsoft.com, with nothing after it).` };
  }
  if (!DATABASE_NAME.test(name)) {
    return { target: null, message: `${DATABASE_SECRET} is not a KQL database name (letters, digits, spaces, dots, dashes and underscores).` };
  }
  return { target: { queryUri: uri.replace(/\/$/, ''), database: name }, message: '' };
}

/**
 * Everything the read needs, from the five settings: the database and the service principal. None set means the app
 * is not connected, and says nothing; some set means something is missing, and the message names it (never a value).
 */
export function readSettings(values: SettingValues): { settings: CapacityEventsSettings | null; message: string } {
  const text = (value: string | null | undefined) => (typeof value === 'string' ? value.trim() : '');
  const given = {
    queryUri: text(values.queryUri),
    database: text(values.database),
    tenantId: text(values.tenantId),
    clientId: text(values.clientId),
    clientSecret: text(values.clientSecret),
  };
  const missing = (Object.keys(SETTING_NAMES) as Array<keyof typeof SETTING_NAMES>).filter((key) => given[key] === '');
  if (missing.length === Object.keys(SETTING_NAMES).length) return { settings: null, message: '' };
  if (missing.length > 0) {
    return { settings: null, message: `Set all five settings of the capacity events read: ${missing.map((key) => SETTING_NAMES[key]).join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set.` };
  }
  const { target, message } = readTarget(given.queryUri, given.database);
  if (target === null) return { settings: null, message };
  if (!GUID.test(given.tenantId)) return { settings: null, message: `${SETTING_NAMES.tenantId} is not a tenant id (a GUID).` };
  if (!GUID.test(given.clientId)) return { settings: null, message: `${SETTING_NAMES.clientId} is not an application (client) id (a GUID).` };
  if (!CLIENT_SECRET.test(given.clientSecret) || GUID.test(given.clientSecret)) {
    return { settings: null, message: `${SETTING_NAMES.clientSecret} does not look like a client secret: use the secret’s value, not its id.` };
  }
  return { settings: { target, credential: { tenantId: given.tenantId.toLowerCase(), clientId: given.clientId.toLowerCase(), clientSecret: given.clientSecret } }, message: '' };
}

/** Whether the app is connected, without signing in or reading anything from the database. */
export function capacityEventsStatus(values: SettingValues, serverTimeMs: number = Date.now()): CapacityEventsStatus {
  const { settings, message } = readSettings(values);
  return { configured: settings !== null, database: settings?.target.database ?? '', message, serverTimeMs };
}

/** A short, plain line from Kusto's error body, without its stack or the query. */
function kustoMessage(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
    const text = error ? (typeof error['@message'] === 'string' ? error['@message'] : typeof error.message === 'string' ? error.message : '') : '';
    return text.replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_CHARS);
  } catch {
    return '';
  }
}

function httpFailure(status: number, body: string, database: string): Failure {
  if (status === 401) return fail('no-token', 'The KQL service did not accept the service principal’s token.', database);
  if (status === 403) {
    return fail('no-permission', 'The service principal cannot read this KQL database: give it at least the Viewer role on the database.', database);
  }
  if (status === 404) return fail('not-found', 'The app is connected to a KQL database that was not found at that address.', database);
  if (status === 429) return fail('busy', 'The KQL database is busy. Try again in a few seconds.', database);
  if (status === 400) {
    const detail = kustoMessage(body);
    return fail('query-error', `The KQL database refused the query${detail ? `: ${detail}` : '.'} Is this the Capacity Utilization database of the accelerator?`, database);
  }
  return fail('unavailable', `The KQL database returned ${status}.`, database);
}

/** What Microsoft Entra said when it would not sign the service principal in, in plain words. Only its error number is used. */
function signInMessage(status: number, code: number | null): string {
  switch (code) {
    case 7000215:
      return 'Microsoft Entra did not accept the service principal’s secret (AADSTS7000215): set CAPACITY_EVENTS_CLIENT_SECRET again with the secret’s value, not its id.';
    case 7000222:
      return 'The service principal’s secret has expired (AADSTS7000222): create a new one and set CAPACITY_EVENTS_CLIENT_SECRET again.';
    case 700016:
      return 'Microsoft Entra does not know this client id in that tenant (AADSTS700016): check CAPACITY_EVENTS_CLIENT_ID and CAPACITY_EVENTS_TENANT_ID.';
    case 90002:
    case 900023:
      return `Microsoft Entra does not know this tenant (AADSTS${code}): check CAPACITY_EVENTS_TENANT_ID.`;
    default:
      if (code !== null) return `Microsoft Entra did not sign the service principal in (AADSTS${code}).`;
      if (status === 429 || status >= 500) return 'Microsoft Entra is not answering right now. Try again in a moment.';
      return `Microsoft Entra did not sign the service principal in (HTTP ${status}).`;
  }
}

export type SignIn = { ok: true; token: string } | { ok: false; message: string };

/**
 * Signs the service principal in to Microsoft Entra for the KQL service (client credentials). The secret goes only
 * in the body of this one request; nothing from the answer but its error number is kept or logged.
 */
export async function signIn(credential: CapacityEventsCredential, doFetch: typeof fetch = fetch): Promise<SignIn> {
  const started = Date.now();
  try {
    const response = await doFetch(`${AUTHORITY}/${credential.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: credential.clientId, client_secret: credential.clientSecret, scope: KUSTO_SCOPE }).toString(),
      signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
    });
    let parsed: unknown = null;
    try {
      parsed = JSON.parse((await response.text()).slice(0, MAX_BODY_CHARS));
    } catch {
      parsed = null;
    }
    const token = isRecord(parsed) && typeof parsed.access_token === 'string' ? parsed.access_token : '';
    if (response.ok && token !== '') {
      console.log(JSON.stringify({ evt: 'capacityEvents.signIn', ok: true, ms: Date.now() - started }));
      return { ok: true, token };
    }
    const errorCodes = isRecord(parsed) && Array.isArray(parsed.error_codes) ? parsed.error_codes : [];
    const code = typeof errorCodes[0] === 'number' ? errorCodes[0] : null;
    console.log(JSON.stringify({ evt: 'capacityEvents.signIn', ok: false, status: response.status, code, ms: Date.now() - started }));
    return { ok: false, message: signInMessage(response.status, code) };
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return { ok: false, message: 'Microsoft Entra took too long to answer. Try again in a moment.' };
    }
    console.error('capacityEvents sign-in failed', error instanceof Error ? error.name : 'unknown');
    return { ok: false, message: 'Microsoft Entra could not be reached to sign the service principal in.' };
  }
}

type KustoAnswer = { ok: true; body: string; status: number; ms: number } | { ok: false; failure: Failure };

/** Sends one query to the database and gives back the body of its answer, or why it failed (logged, without the query). */
async function askKusto(csl: string, token: string, target: CapacityEventsTarget, event: string, doFetch: typeof fetch): Promise<KustoAnswer> {
  const database = target.database;
  const started = Date.now();
  try {
    const response = await doFetch(`${target.queryUri}/v1/rest/query`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json',
        'x-ms-client-request-id': `KPC.ai-cu-planner;${globalThis.crypto.randomUUID()}`,
      },
      body: JSON.stringify({ db: database, csl, properties: { Options: { request_readonly: true, servertimeout: SERVER_TIMEOUT } } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await response.text()).slice(0, MAX_BODY_CHARS);
    if (!response.ok) {
      const failure = httpFailure(response.status, body, database);
      console.log(JSON.stringify({ evt: event, ok: false, code: failure.code, status: response.status, ms: Date.now() - started }));
      return { ok: false, failure };
    }
    return { ok: true, body, status: response.status, ms: Date.now() - started };
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return { ok: false, failure: fail('timeout', 'The KQL database took too long to answer. If its Eventhouse was idle it may still be starting: try again.', database) };
    }
    console.error(`${event} failed`, error instanceof Error ? error.name : 'unknown');
    return { ok: false, failure: fail('unavailable', 'The KQL database could not be reached.', database) };
  }
}

/* ----------------------------------------------------------------------------------------- *
 * The operations of a model in a window of time: what the test queries cost, one by one
 * ----------------------------------------------------------------------------------------- */

function operationsFailure(code: string, message: string, database = ''): CapacityEventOperationsResult {
  return { ok: false, code, message, operations: [], truncated: false, database };
}

const asOperationsFailure = (failure: Failure): CapacityEventOperationsResult => operationsFailure(failure.code, failure.message, failure.database);

/** Why a window is refused, in plain words. The numbers are the limits of the shared package. */
function windowMessage(problem: OperationsWindowProblem): string {
  const hours = (ms: number) => ms / 3_600_000;
  switch (problem) {
    case 'too-old':
      return `The window starts more than ${hours(MAX_OPERATIONS_LOOKBACK_MS)} hours ago. Only the last ${hours(MAX_OPERATIONS_LOOKBACK_MS)} hours can be read: run the test queries again and read their cost right after.`;
    case 'too-late':
      return `The window ends more than ${MAX_OPERATIONS_LEAD_MS / 60_000} minutes after the time of the app's backend, and an operation that has not run yet cannot be read. If the clock of this computer is wrong, set it right.`;
    default:
      return `The window must be two moments in UTC (like 2026-11-18T13:21:07Z), the first before the second and at most ${hours(MAX_OPERATIONS_SPAN_MS)} hours apart.`;
  }
}

/** The query for a request, or why the request is refused. `nowMs` is the clock of the function's host: a window must be a recent one. */
function checkOperationsRequest(
  request: CapacityEventOperationsRequest,
  allowed: AllowList,
  database: string,
  nowMs: number
): { csl: string } | { failure: CapacityEventOperationsResult } {
  if (allowed.mode === 'not-configured') return { failure: operationsFailure('not-configured', NOT_CONFIGURED_MESSAGE, database) };
  const model = typeof request?.model === 'string' ? request.model : '';
  if (!isModelGuid(model)) return { failure: operationsFailure('bad-request', 'The model id must be a GUID.', database) };
  const window = { fromUtc: request?.fromUtc, toUtc: request?.toUtc };
  const csl = operationsQuery(model, window, nowMs);
  if (csl === null) {
    // The model id is fine, so the window is what the query refused.
    return { failure: operationsFailure('bad-request', windowMessage(operationsWindowProblem(window, nowMs) ?? 'invalid'), database) };
  }
  if (!allows(allowed, model)) return { failure: operationsFailure('not-allowed', NOT_ALLOWED_MESSAGE, database) };
  return { csl };
}

/**
 * The operations in Kusto's v1 answer, read by the names of their columns; a row that cannot be read is left out.
 * Null when the answer has no table with those columns.
 */
export function operationsOf(body: string): EventOperation[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const tables = isRecord(parsed) && Array.isArray(parsed.Tables) ? parsed.Tables : [];
  for (const table of tables) {
    if (!isRecord(table) || !Array.isArray(table.Columns) || !Array.isArray(table.Rows)) continue;
    const names = table.Columns.map((column) => (isRecord(column) && typeof column.ColumnName === 'string' ? column.ColumnName : ''));
    const [start, duration, cost, delay] = OPERATIONS_COLUMNS.map((name) => names.indexOf(name));
    if (start < 0 || duration < 0 || cost < 0 || delay < 0) continue;
    const operations: EventOperation[] = [];
    for (const row of table.Rows) {
      if (!Array.isArray(row)) continue;
      const startUtc: unknown = row[start];
      const durationMs: unknown = row[duration];
      const cuSeconds: unknown = row[cost];
      const delayMs: unknown = row[delay] ?? 0;
      const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
      if (typeof startUtc !== 'string' || Number.isNaN(Date.parse(startUtc)) || !number(durationMs) || !number(cuSeconds) || !number(delayMs)) continue;
      operations.push({ startUtc, durationMs, cuSeconds, delayMs });
    }
    return operations;
  }
  return null;
}

/**
 * Reads the operations of one model between two moments, with a token already in hand. A window with nothing in it
 * is a good answer (the events may not have arrived yet), not a failure. Never throws for an expected failure.
 * `nowMs` is the clock the window is judged by (the host's, unless a test says otherwise).
 */
export async function readCapacityOperations(
  request: CapacityEventOperationsRequest,
  token: string,
  target: CapacityEventsTarget,
  allowed: AllowList,
  doFetch: typeof fetch = fetch,
  nowMs: number = Date.now()
): Promise<CapacityEventOperationsResult> {
  const database = target.database;
  const checked = checkOperationsRequest(request, allowed, database, nowMs);
  if ('failure' in checked) return checked.failure;

  const answer = await askKusto(checked.csl, token, target, 'capacityEventOperations', doFetch);
  if (!answer.ok) return asOperationsFailure(answer.failure);
  const operations = operationsOf(answer.body);
  if (operations === null) {
    console.log(JSON.stringify({ evt: 'capacityEventOperations', ok: false, code: 'query-error', status: answer.status, ms: answer.ms }));
    return operationsFailure('query-error', 'The KQL database answered with no result.', database);
  }
  console.log(JSON.stringify({ evt: 'capacityEventOperations', ok: true, rows: operations.length, ms: answer.ms }));
  return { ok: true, code: '', message: '', operations, truncated: operations.length >= MAX_OPERATIONS_ROWS, database };
}

/** The whole read of the operations: refuse what is not valid or not allowed before anything is sent, sign in, then read. */
export async function runCapacityOperations(
  request: CapacityEventOperationsRequest,
  settings: CapacityEventsSettings,
  allowed: AllowList,
  doFetch: typeof fetch = fetch,
  nowMs: number = Date.now()
): Promise<CapacityEventOperationsResult> {
  const database = settings.target.database;
  const checked = checkOperationsRequest(request, allowed, database, nowMs);
  if ('failure' in checked) return checked.failure;
  const token = await signIn(settings.credential, doFetch);
  if (!token.ok) return operationsFailure('no-token', token.message, database);
  return readCapacityOperations(request, token.token, settings.target, allowed, doFetch, nowMs);
}

/** The answer when the app has no KQL database to read the operations from. */
export function operationsNotConfigured(): CapacityEventOperationsResult {
  return operationsFailure('not-configured', 'The app is not connected to a Capacity Events accelerator yet.');
}
