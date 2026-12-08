// Reads from the Capacity Events accelerator (the Capacity Utilization KQL database of the Fabric Platform Monitoring accelerator): what the questions of a measurement cost, one row for each
// operation of the capacity (its table CapacityOperation). It runs as the person who is signed in to the Azure CLI, with their token, and only reads: every query is a plain read that the
// service is told to refuse to write with (request_readonly), and none is built from anything but GUIDs and moments that were checked.
// The app reads the same table for the cost of its test queries (packages/shared/src/capacity-events.ts: the filter that says an operation "ran" is the same).
import { randomUUID } from 'node:crypto';
import { sleep as wait } from './cli.mjs';

// Rows that one read returns at the most. A run of at most 100 questions leaves a few hundred rows of the agent; a model that other people use heavily during the run can leave
// many more than that, and a figure from a cut list would be wrong without saying so, so a read that would be cut is an error instead.
export const AGENT_ROW_LIMIT = 5000;
export const MODEL_ROW_LIMIT = 100_000;
const ATTEMPTS = 4;
const TIMEOUT_MS = 90_000;
const SERVER_TIMEOUT = '00:01:30';

export class EventsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EventsError';
  }
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const guid = (value) => {
  if (typeof value !== 'string' || !GUID.test(value)) throw new Error('A model or agent id in a query is not a GUID.');
  return value.toLowerCase();
};
const moment = (ms) => {
  if (!Number.isFinite(ms)) throw new Error('A time in a query is not a moment.');
  return new Date(ms).toISOString();
};
const windowClause = (fromMs, toMs) => {
  const from = moment(fromMs);
  const to = moment(toMs);
  if (!(toMs > fromMs)) throw new Error('The end of the window of a query is before its start.');
  return `| where operationStartTime >= datetime(${from}) and operationStartTime < datetime(${to})`;
};

// The rule "ran": the capacity did not reject the operation and it was not invalid, as FUAM counts the operations that ran.
const RAN = '| where status !in ("Rejected", "Invalid")';

// Moments in Kusto's answers have up to seven digits of fraction: a millisecond is what is kept (it is cut, not rounded).
export function parseKustoTime(text) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(String(text ?? ''));
  if (!match) return Number.NaN;
  const seconds = Date.parse(`${match[1]}Z`);
  return Number.isNaN(seconds) ? Number.NaN : seconds + Number((match[2] ?? '').slice(0, 3).padEnd(3, '0'));
}

export const clockQuery = () => 'print serverNow = now()';

export const capacitiesQuery = () => [
  '// Which capacities the accelerator holds events of, and when it last received one.',
  'CapacityOperation',
  "| where ['time'] > ago(1d)",
  "| summarize rows = count(), newestIngestion = max(ingestion_time()), newestEvent = max(todatetime(['time'])) by capacityId = tostring(capacityId)",
  '| extend serverNow = now()',
].join('\n');

// A row is told from another by all of this and not by its id alone: if one event were to give two rows (the two minutes of a call), they would share an id, and counting that id once would lose a row.
const ROW_ID = 'rowId = strcat(tostring(id), "|", tostring([\'time\']), "|", tostring(operationStartTime), "|", tostring(durationMs), "|", tostring(capacityUnitMs))';

export function agentRowsQuery(agentId, fromMs, toMs) {
  return [
    '// The AI Query rows of one data agent between two moments (UTC), one row each: what its questions cost.',
    `let agent = guid(${guid(agentId)});`,
    'CapacityOperation',
    '| where itemId == agent and operationName == "AI Query"',
    windowClause(fromMs, toMs),
    RAN,
    `| project ${ROW_ID}, startUtc = operationStartTime, durationMs, cuMs = todouble(capacityUnitMs), utilization = tostring(utilizationType), identity = tostring(identityValue), status = tostring(status)`,
    '| order by startUtc asc',
    `| take ${AGENT_ROW_LIMIT + 1}`,
  ].join('\n');
}

// Every kind of operation of the models, not only the queries: that a model was in use before the run is what says that it was not idle.
export function modelOperationsQuery(modelIds, fromMs, toMs) {
  if (!Array.isArray(modelIds) || modelIds.length === 0) throw new Error('A query of the models needs at least one model.');
  return [
    '// The operations of some semantic models between two moments (UTC), one row each.',
    `CapacityOperation`,
    `| where itemId in (${modelIds.map((id) => `guid(${guid(id)})`).join(', ')})`,
    windowClause(fromMs, toMs),
    RAN,
    `| project ${ROW_ID}, itemId = tostring(itemId), operationName = tostring(operationName), startUtc = operationStartTime, durationMs, cuMs = todouble(capacityUnitMs)`,
    '| order by startUtc asc',
    `| take ${MODEL_ROW_LIMIT + 1}`,
  ].join('\n');
}

// A short, plain line from Kusto's error body, without its stack.
function kustoMessage(body) {
  try {
    const error = JSON.parse(body)?.error;
    const text = typeof error?.['@message'] === 'string' ? error['@message'] : typeof error?.message === 'string' ? error.message : '';
    return text.replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch {
    return '';
  }
}

function failure(status, body, database) {
  if (status === 401) return 'The KQL service did not accept your sign-in (HTTP 401). Sign in again with "az login" (to the tenant that holds the accelerator) and run the command again.';
  if (status === 403) return `You are not allowed to read the KQL database "${database}" (HTTP 403): ask a database administrator for at least the Viewer role on it.`;
  if (status === 404) return `The KQL database "${database}" was not found at that query address (HTTP 404): check --events-uri and --events-database.`;
  if (status === 429) return 'The KQL database is busy (HTTP 429). Try again in a minute.';
  if (status === 400) {
    const detail = kustoMessage(body);
    return `The KQL database refused the query (HTTP 400)${detail ? `: ${detail}` : '.'} Is this the Capacity Utilization database of the accelerator?`;
  }
  return `The KQL database answered HTTP ${status}.`;
}

// `token` gives the access token of the person for the KQL service (a string, or a promise of one); `fetch`, `sleep` and `now` are replaced in the tests.
export function createEventsReader({ queryUri, database, token, fetch: request = fetch, sleep = wait, now = Date.now }) {
  const base = queryUri.replace(/\/$/, '');

  // One query. Reads are asked again when the service is busy or the connection drops; a refusal of the sign-in or of the query is not.
  async function runQuery(csl, columns) {
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await request(`${base}/v1/rest/query`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${await token()}`,
            'Content-Type': 'application/json; charset=utf-8',
            Accept: 'application/json',
            'x-ms-client-request-id': `KPC.ai-cu-planner;${randomUUID()}`,
          },
          body: JSON.stringify({ db: database, csl, properties: { Options: { request_readonly: true, servertimeout: SERVER_TIMEOUT } } }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        if (attempt < ATTEMPTS) { await sleep(2000 * attempt); continue; }
        throw new EventsError(`The KQL database did not answer (${error?.cause?.code ?? error?.cause?.message ?? error?.message}).`);
      }
      const body = await response.text();
      if (!response.ok) {
        if ((response.status === 429 || response.status >= 500) && attempt < ATTEMPTS) { await sleep(2000 * attempt); continue; }
        throw new EventsError(failure(response.status, body, database));
      }
      return tableOf(body, columns);
    }
  }

  async function serverClock({ samples = 3 } = {}) {
    const taken = [];
    for (let i = 0; i < samples; i++) {
      const sent = now();
      const [row] = await runQuery(clockQuery(), ['serverNow']);
      const received = now();
      const server = parseKustoTime(row?.serverNow);
      if (Number.isNaN(server)) throw new EventsError('The KQL database did not say what time it is.');
      taken.push({ offsetMs: (sent + received) / 2 - server, roundTripMs: received - sent });
    }
    const best = taken.reduce((a, b) => (b.roundTripMs < a.roundTripMs ? b : a));
    return { offsetMs: Math.round(best.offsetMs), errorMs: best.roundTripMs / 2 };
  }

  async function capacities() {
    const rows = await runQuery(capacitiesQuery(), ['capacityId', 'rows', 'newestIngestion', 'newestEvent', 'serverNow']);
    if (rows.length === 0) return { serverNowMs: null, capacities: [] };
    return {
      serverNowMs: parseKustoTime(rows[0].serverNow),
      capacities: rows.map((row) => {
        const ingested = parseKustoTime(row.newestIngestion);
        return { capacityId: String(row.capacityId).toLowerCase(), rows: row.rows, newestMs: Number.isNaN(ingested) ? parseKustoTime(row.newestEvent) : ingested };
      }),
    };
  }

  async function agentRows({ agentId, fromMs, toMs }) {
    const rows = await runQuery(agentRowsQuery(agentId, fromMs, toMs), ['rowId', 'startUtc', 'durationMs', 'cuMs', 'utilization', 'identity', 'status']);
    if (rows.length > AGENT_ROW_LIMIT) throw new EventsError(`The agent has more than ${AGENT_ROW_LIMIT} rows in the time of this run: somebody else is using it heavily. A measurement needs a quiet agent.`);
    return rows.map((row) => ({ rowId: row.rowId, startMs: parseKustoTime(row.startUtc), durationMs: Number(row.durationMs), cuMs: Number(row.cuMs), utilization: row.utilization, identity: row.identity, status: row.status }));
  }

  async function modelOperations({ modelIds, fromMs, toMs }) {
    const rows = await runQuery(modelOperationsQuery(modelIds, fromMs, toMs), ['rowId', 'itemId', 'operationName', 'startUtc', 'durationMs', 'cuMs']);
    if (rows.length > MODEL_ROW_LIMIT) throw new EventsError(`The models have more than ${MODEL_ROW_LIMIT} operations in the time of this run: other people use them heavily. A measurement needs quiet models.`);
    return rows.map((row) => ({ rowId: row.rowId, itemId: String(row.itemId).toLowerCase(), operationName: row.operationName, startMs: parseKustoTime(row.startUtc), durationMs: Number(row.durationMs), cuMs: Number(row.cuMs) }));
  }

  return { runQuery, serverClock, capacities, agentRows, modelOperations };
}

// The rows of the first table of Kusto's v1 answer, as objects by the names of their columns (only the named ones when some are asked for).
function tableOf(body, wanted) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  const table = (Array.isArray(parsed?.Tables) ? parsed.Tables : []).find((t) => Array.isArray(t?.Columns) && Array.isArray(t?.Rows));
  if (!table) throw new EventsError('The KQL database answered with no result.');
  const names = table.Columns.map((column) => String(column?.ColumnName ?? ''));
  for (const name of wanted ?? []) if (!names.includes(name)) throw new EventsError(`The KQL database answered with no column "${name}".`);
  const keep = wanted ?? names;
  return table.Rows.map((row) => Object.fromEntries(keep.map((name) => [name, row[names.indexOf(name)]])));
}
