import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_ROW_LIMIT, EventsError, MODEL_ROW_LIMIT, agentRowsQuery, capacitiesQuery, clockQuery, createEventsReader, modelOperationsQuery, parseKustoTime } from '../scripts/lib/measure-events.mjs';

const URI = 'https://abc-123.z1.kusto.fabric.microsoft.com';
const AGENT = 'aaaaaaaa-1111-4111-8111-111111111111';
const MODEL_A = 'BBBBBBBB-2222-4222-8222-222222222222';
const MODEL_B = 'cccccccc-3333-4333-8333-333333333333';
const CAP = 'dddddddd-4444-4444-8444-444444444444';
const TOKEN = 'token-that-must-stay-secret';
const T0 = Date.parse('2026-12-08T10:00:00.000Z');

// Kusto's v1 answer: a primary table, then the tables about the query that the service adds.
const answer = (columns, rows) => ({ Tables: [{ TableName: 'Table_0', Columns: columns.map((name) => ({ ColumnName: name, DataType: 'String', ColumnType: 'string' })), Rows: rows }, { TableName: 'Table_1', Columns: [], Rows: [] }] });
const reply = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
// A reader over a scripted service: `script` answers the calls in order (a function or a Response); the calls are kept.
function reader(script, extra = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = script.shift();
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next() : next;
  };
  const waits = [];
  const events = createEventsReader({ queryUri: `${URI}/`, database: 'Capacity Utilization', token: () => TOKEN, fetch, sleep: async (ms) => { waits.push(ms); }, ...extra });
  return { events, calls, waits };
}

test('moments from Kusto are read to the millisecond whatever the number of digits of the fraction, and what is not a moment is not one', () => {
  assert.equal(parseKustoTime('2026-12-08T10:00:00.4489169Z'), T0 + 448);
  assert.equal(parseKustoTime('2026-12-08T10:00:00Z'), T0);
  assert.equal(parseKustoTime('2026-12-08T10:00:00.5Z'), T0 + 500);
  assert.equal(parseKustoTime('2026-12-08T10:00:00.9999999Z'), T0 + 999);
  assert.ok(Number.isNaN(parseKustoTime('yesterday')) && Number.isNaN(parseKustoTime(null)) && Number.isNaN(parseKustoTime('2026-12-08 10:00:00')));
});

test('the queries read the accelerator and nothing else: ids are GUIDs and moments are moments or the query is not made, and none is a control command', () => {
  const agent = agentRowsQuery(AGENT, T0, T0 + 60_000);
  assert.match(agent, /let agent = guid\(aaaaaaaa-1111-4111-8111-111111111111\);/);
  assert.match(agent, /itemId == agent and operationName == "AI Query"/);
  assert.match(agent, /operationStartTime >= datetime\(2026-12-08T10:00:00\.000Z\) and operationStartTime < datetime\(2026-12-08T10:01:00\.000Z\)/);
  assert.match(agent, /status !in \("Rejected", "Invalid"\)/);
  assert.match(agent, /rowId = strcat\(tostring\(id\), "\|", tostring\(\['time'\]\), "\|", tostring\(operationStartTime\), "\|", tostring\(durationMs\), "\|", tostring\(capacityUnitMs\)\)/, 'a row is told from another by all of this, not by its id alone');
  assert.match(agent, /cuMs = todouble\(capacityUnitMs\)/);
  assert.match(agent, new RegExp(`take ${AGENT_ROW_LIMIT + 1}$`));
  const models = modelOperationsQuery([MODEL_A, MODEL_B], T0, T0 + 60_000);
  assert.match(models, /itemId in \(guid\(bbbbbbbb-2222-4222-8222-222222222222\), guid\(cccccccc-3333-4333-8333-333333333333\)\)/);
  assert.match(models, /rowId = strcat\(tostring\(id\), "\|", tostring\(\['time'\]\)/);
  assert.match(models, new RegExp(`take ${MODEL_ROW_LIMIT + 1}$`));
  for (const csl of [agent, models, capacitiesQuery(), clockQuery()]) assert.doesNotMatch(csl, /^\s*\./m, 'a control command starts with a period');
  assert.throws(() => agentRowsQuery('x") | drop', T0, T0 + 1), /not a GUID/);
  assert.throws(() => modelOperationsQuery([MODEL_A, 'nope'], T0, T0 + 1), /not a GUID/);
  assert.throws(() => modelOperationsQuery([], T0, T0 + 1), /at least one model/);
  assert.throws(() => agentRowsQuery(AGENT, Number.NaN, T0), /not a moment/);
  assert.throws(() => agentRowsQuery(AGENT, T0, T0 - 1), /before/);
});

test('a query goes to the database that was named, read-only, with the sign-in of the person in the header only', async () => {
  const { events, calls } = reader([reply(answer(['serverNow'], [['2026-12-08T10:00:00.250Z']]))]);
  await events.runQuery('print serverNow = now()');
  assert.equal(calls[0].url, `${URI}/v1/rest/query`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.match(calls[0].init.headers['x-ms-client-request-id'], /^KPC\.ai-cu-planner;/);
  assert.equal(calls[0].body.db, 'Capacity Utilization');
  assert.equal(calls[0].body.csl, 'print serverNow = now()');
  assert.equal(calls[0].body.properties.Options.request_readonly, true, 'the service itself refuses anything that writes');
  assert.ok(!calls[0].url.includes(TOKEN) && !JSON.stringify(calls[0].body).includes(TOKEN));
});

test('the rows are read by the names of their columns, not by their position', async () => {
  const { events } = reader([reply(answer(['b', 'a'], [[2, 'x'], [3, 'y']]))]);
  assert.deepEqual(await events.runQuery('t', ['a', 'b']), [{ a: 'x', b: 2 }, { a: 'y', b: 3 }]);
  const missing = reader([reply(answer(['a'], [['x']]))]);
  await assert.rejects(missing.events.runQuery('t', ['a', 'b']), /answered with no column "b"/);
  await assert.rejects(reader([reply({ Tables: [] })]).events.runQuery('t', ['a']), /answered with no result/);
  await assert.rejects(reader([reply('not json')]).events.runQuery('t', ['a']), /answered with no result/);
});

test('the clock of the accelerator against this computer: the offset comes from the call that took the least, and says how sure it is', async () => {
  // This computer is 2.5 s ahead. Round trips of 3000, 200 and 1000 ms; the service reads its clock in the middle of the fast one, and at the start of the slow ones.
  let local = T0 + 10_000;
  const server = (atLocal) => new Date(atLocal - 2500).toISOString();
  const trips = [[0, 3000], [100, 100], [0, 1000]];
  const script = trips.map(([before, after]) => () => {
    local += before;
    const body = answer(['serverNow'], [[server(local)]]);
    local += after;
    return reply(body);
  });
  const { events } = reader(script, { now: () => local });
  const clock = await events.serverClock({ samples: 3 });
  assert.equal(clock.offsetMs, 2500, 'the fast call is exact; the slow ones would have said 4000 and 3000');
  assert.equal(clock.errorMs, 100);
});

test('which capacities the accelerator holds events of and when each last received one, by the time they were written and read, with the clock of the accelerator', async () => {
  const rows = [[CAP.toUpperCase(), 120, '2026-12-08T09:59:30.5000000Z', '2026-12-08T09:59:20.0000000Z', '2026-12-08T10:00:00.0000000Z'], ['eeeeeeee-5555-4555-8555-555555555555', 3, null, '2026-12-08T09:00:00.0000000Z', '2026-12-08T10:00:00.0000000Z']];
  const { events, calls } = reader([reply(answer(['capacityId', 'rows', 'newestIngestion', 'newestEvent', 'serverNow'], rows))]);
  const result = await events.capacities();
  assert.match(calls[0].body.csl, /summarize rows = count\(\), newestIngestion = max\(ingestion_time\(\)\)/);
  assert.equal(result.serverNowMs, T0);
  assert.deepEqual(result.capacities, [
    { capacityId: CAP, rows: 120, newestMs: T0 - 29_500 },
    { capacityId: 'eeeeeeee-5555-4555-8555-555555555555', rows: 3, newestMs: T0 - 3_600_000 },
  ]);
  const none = reader([reply(answer(['capacityId', 'rows', 'newestIngestion', 'newestEvent', 'serverNow'], []))]);
  assert.deepEqual(await none.events.capacities(), { serverNowMs: null, capacities: [] });
});

test('the AI Query rows of an agent are read as figures: id, minute, length, CU-milliseconds, utilization, identity', async () => {
  const columns = ['rowId', 'startUtc', 'durationMs', 'cuMs', 'utilization', 'identity', 'status'];
  const { events } = reader([reply(answer(columns, [['r1', '2026-12-08T10:00:00Z', 60000, 984170, 'Background', 'U1', 'Success']]))]);
  assert.deepEqual(await events.agentRows({ agentId: AGENT, fromMs: T0 - 60_000, toMs: T0 + 600_000 }), [{ rowId: 'r1', startMs: T0, durationMs: 60_000, cuMs: 984_170, utilization: 'Background', identity: 'U1', status: 'Success' }]);
});

test('the operations of the models are read as figures, and more rows than the limit is an error, never a silent cut', async () => {
  const columns = ['rowId', 'itemId', 'operationName', 'startUtc', 'durationMs', 'cuMs'];
  const { events } = reader([reply(answer(columns, [['o1', MODEL_A, 'Query', '2026-12-08T10:00:19.6000000Z', 31, 496]]))]);
  assert.deepEqual(await events.modelOperations({ modelIds: [MODEL_A], fromMs: T0, toMs: T0 + 60_000 }), [{ rowId: 'o1', itemId: MODEL_A.toLowerCase(), operationName: 'Query', startMs: T0 + 19_600, durationMs: 31, cuMs: 496 }]);
  const crowd = Array.from({ length: MODEL_ROW_LIMIT + 1 }, (_, i) => [`o${i}`, MODEL_A, 'Query', '2026-12-08T10:00:00Z', 1, 1]);
  await assert.rejects(reader([reply(answer(columns, crowd))]).events.modelOperations({ modelIds: [MODEL_A], fromMs: T0, toMs: T0 + 60_000 }), new RegExp(`more than ${MODEL_ROW_LIMIT} operations`));
  const rows = Array.from({ length: AGENT_ROW_LIMIT + 1 }, (_, i) => [`r${i}`, '2026-12-08T10:00:00Z', 60000, 1, 'Background', 'u', 'Success']);
  await assert.rejects(reader([reply(answer(['rowId', 'startUtc', 'durationMs', 'cuMs', 'utilization', 'identity', 'status'], rows))]).events.agentRows({ agentId: AGENT, fromMs: T0, toMs: T0 + 1 }), /more than 5000 rows/);
});

test('what the KQL service says when it refuses, in words that say what to do, without the query and without the token', async () => {
  const refused = async (status, body = '') => reader([reply(body, status)]).events.runQuery('t').catch((error) => error);
  const e401 = await refused(401);
  assert.ok(e401 instanceof EventsError);
  assert.match(e401.message, /did not accept your sign-in \(HTTP 401\).*az login/);
  assert.match((await refused(403)).message, /not allowed to read the KQL database "Capacity Utilization" \(HTTP 403\).*Viewer/);
  assert.match((await refused(404)).message, /"Capacity Utilization" was not found at that query address \(HTTP 404\).*--events-uri/);
  const e400 = await refused(400, JSON.stringify({ error: { '@message': 'Failed to resolve table  CapacityOperationX', code: 'x' } }));
  assert.match(e400.message, /refused the query \(HTTP 400\): Failed to resolve table CapacityOperationX/);
  for (const error of [e401, e400]) assert.ok(!error.message.includes(TOKEN) && !error.message.includes('print serverNow'));
});

test('a busy or unavailable service, or a connection that drops, is asked again a few times and then reported with what dropped', async () => {
  const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  const ok = reply(answer(['serverNow'], [['2026-12-08T10:00:00Z']]));
  const retried = reader([reply('', 429), dropped(), reply('', 503), ok]);
  assert.equal((await retried.events.runQuery('t', ['serverNow'])).length, 1);
  assert.deepEqual(retried.waits, [2000, 4000, 6000]);
  assert.equal(retried.calls.length, 4);
  await assert.rejects(reader([dropped(), dropped(), dropped(), dropped()]).events.runQuery('t'), /did not answer \(ECONNRESET\)/);
  await assert.rejects(reader([reply('', 429), reply('', 429), reply('', 429), reply('', 429)]).events.runQuery('t'), /busy \(HTTP 429\)/);
  const authFailure = reader([reply('', 401), ok]);
  await assert.rejects(authFailure.events.runQuery('t'));
  assert.equal(authFailure.calls.length, 1, 'a refusal of the sign-in is not asked again');
});
