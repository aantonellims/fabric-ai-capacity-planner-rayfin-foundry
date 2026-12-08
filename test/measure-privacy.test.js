import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventsReader } from '../scripts/lib/measure-events.mjs';
import { parseArgs } from '../scripts/lib/measure-options.mjs';
import { createRoute } from '../scripts/lib/measure-route.mjs';
import { runMeasurement } from '../scripts/lib/measure-run.mjs';
import { IDS, OUTPUT_FILE, QUESTIONS_FILE, lines, makeWorld } from '../scripts/__fixtures__/measure-world.mjs';

// The whole tool, the real route, accelerator reader and run, over a service that answers like the real ones and is full of things that must never come out: the answers of the agent, the queries
// it generated, the values in them, the instructions it was given, the questions, the sign-in tokens, and what the services say when they refuse. Whatever the tool prints or writes is searched for them.
const URI = 'https://abc-123.z1.kusto.fabric.microsoft.com';
const CANARIES = {
  answer: 'ANSWER-TEXT-CANARY-7731', dax: 'GENERATED-DAX-CANARY-4417', value: 'DATA-VALUE-CANARY-8890', nlq: 'NATURAL-LANGUAGE-QUERY-CANARY-9023', modelName: 'MODEL-NAME-CANARY-5521',
  instructions: 'INSTRUCTIONS-CANARY-1188', sourceName: 'SOURCE-NAME-CANARY-2204', serviceError: 'SERVICE-ERROR-CANARY-3375', reasoning: 'REASONING-CANARY-6102',
};
const TOKENS = { fabric: 'FABRIC-TOKEN-CANARY-0001', powerbi: 'POWERBI-TOKEN-CANARY-0002', kusto: 'KUSTO-TOKEN-CANARY-0003' };
const QUESTIONS = ['QUESTION-CANARY-ONE about the sales of the north', 'QUESTION-CANARY-TWO about the returns', 'QUESTION-CANARY-THREE about the stock'];
const BASE = `https://workload-9.pbidedicated.windows.net/webapi/capacities/${IDS.capacity}/workloads/ML/AISkill/Automatic/v1/workspaces/${IDS.workspace}/artifacts/${IDS.agent}`;

const reply = (body, status = 200, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const part = (path, body) => ({ path, payload: Buffer.from(JSON.stringify(body)).toString('base64'), payloadType: 'InlineBase64' });
const kusto = (columns, rows) => reply({ Tables: [{ TableName: 'Table_0', Columns: columns.map((ColumnName) => ({ ColumnName })), Rows: rows }] });
const stamp = (ms) => new Date(ms).toISOString().replace('Z', '0000Z');
const DEFINITION = { definition: { parts: [part('Files/Config/draft/stage_config.json', { aiInstructions: CANARIES.instructions }), part('Files/Config/draft/semantic_model-x/datasource.json', { artifactId: IDS.modelA, workspaceId: IDS.workspace, type: 'semantic_model', displayName: CANARIES.sourceName, dataSourceInstructions: CANARIES.instructions })] } };

function answerStream(question, model) {
  const execute = { id: 'fc_1', type: 'function_call', name: 'askPBI.tool.execute', call_id: 'call_1', status: 'completed', arguments: JSON.stringify({ datasource_name: CANARIES.modelName, datasource_type: 'SemanticModel', datasource_artifact_id: model, datasource_workspace_id: IDS.workspace, natural_language_query: `${CANARIES.nlq} ${question}`, code: `EVALUATE ROW("v", "${CANARIES.value}") // ${CANARIES.dax}`, result_file_name: 'r.csv' }) };
  return [
    ': keep-alive\n\n',
    frame('response.created', { type: 'response.created', response: { id: 'resp_1', status: 'queued', instructions: CANARIES.instructions, input: question } }),
    frame('response.output_item.done', { type: 'response.output_item.done', item: execute }),
    frame('response.reasoning_summary_text.done', { type: 'response.reasoning_summary_text.done', text: CANARIES.reasoning }),
    frame('response.output_text.delta', { type: 'response.output_text.delta', delta: CANARIES.answer }),
    frame('response.completed', { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output_text: `${CANARIES.answer} ${CANARIES.value}`, output: [execute], usage: { input_tokens: 4000, output_tokens: 100 } } }),
    'data: [DONE]\n\n',
  ].join('');
}

// The services, by what is asked of them. The accelerator's rows come from the same model of what a question leaves as the other tests', for the questions that were really asked of "the agent".
function services(world, { answer = (i, question) => new Response(answerStream(question, IDS.modelA), { status: 200, headers: { 'content-type': 'text/event-stream' } }), definition, operations } = {}) {
  const log = [];
  return async (url, init = {}) => {
    const target = String(url);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const authorization = init.headers?.Authorization ?? '';
    log.push({ target, authorization });
    if (target === `https://api.fabric.microsoft.com/v1/workspaces/${IDS.workspace}`) return reply({ id: IDS.workspace, displayName: 'Sales', capacityId: IDS.capacity });
    if (target === `https://api.fabric.microsoft.com/v1/workspaces/${IDS.workspace}/items/${IDS.agent}`) return reply({ id: IDS.agent, displayName: 'Sales agent', type: 'DataAgent' });
    if (target.endsWith('/getDefinition')) return definition?.() ?? reply(DEFINITION);
    if (target.startsWith('https://api.fabric.microsoft.com/v1/operations/')) return operations?.(target) ?? reply({ errorCode: 'OperationNotFound' }, 404);
    if (target.endsWith('/clusterDetails')) return reply({ clusterUrl: 'https://cluster-1.analysis.windows.net' });
    if (target.endsWith('/generatemwctokenv2')) return reply({ TargetUriHost: 'workload-9.pbidedicated.windows.net', Token: TOKENS.powerbi });
    if (target.startsWith(`${BASE}/responses`)) {
      const index = world.asks.length;
      const entry = { index, text: body.input, stage: 'draft', askedServer: world.server(), askedLocal: world.local(), answeredServer: null, ok: true };
      world.asks.push(entry);
      world.advance(15_000);
      entry.answeredServer = world.server();
      const result = answer(index, body.input);
      if (result.status >= 400) entry.ok = false;
      return result;
    }
    if (target === `${URI}/v1/rest/query`) {
      const csl = body.csl;
      const times = [...csl.matchAll(/datetime\(([^)]+)\)/g)].map((match) => Date.parse(match[1]));
      if (/print serverNow/.test(csl)) return kusto(['serverNow'], [[stamp(world.server())]]);
      if (/summarize rows = count\(\)/.test(csl)) return kusto(['capacityId', 'rows', 'newestIngestion', 'newestEvent', 'serverNow'], [[IDS.capacity, 100, stamp(world.server() - 20_000), stamp(world.server() - 25_000), stamp(world.server())]]);
      if (/operationName == "AI Query"/.test(csl)) {
        const rows = await world.events.agentRows({ agentId: IDS.agent, fromMs: times[0], toMs: times[1] });
        return kusto(['rowId', 'startUtc', 'durationMs', 'cuMs', 'utilization', 'identity', 'status'], rows.map((r) => [r.rowId, stamp(r.startMs), r.durationMs, r.cuMs, r.utilization, r.identity, r.status]));
      }
      const rows = await world.events.modelOperations({ modelIds: [...csl.matchAll(/guid\(([0-9a-f-]{36})\)/g)].map((m) => m[1]), fromMs: times[0], toMs: times[1] });
      return kusto(['rowId', 'itemId', 'operationName', 'startUtc', 'durationMs', 'cuMs'], rows.map((r) => [r.rowId, r.itemId, r.operationName, stamp(r.startMs), r.durationMs, r.cuMs]));
    }
    throw new Error(`unexpected request ${init.method ?? 'GET'} ${target}`);
  };
}

function wire(world, options = {}) {
  const fetch = services(world, options);
  const token = (resource) => (resource.includes('fabric.microsoft.com') ? TOKENS.fabric : resource.includes('powerbi') ? TOKENS.powerbi : TOKENS.kusto);
  const clock = { sleep: world.io.sleep, now: world.io.now };
  return { ...world.io, route: createRoute({ fetch, token, ...clock }), events: createEventsReader({ queryUri: URI, database: 'Capacity Utilization', token: () => TOKENS.kusto, fetch, ...clock }), me: IDS.me };
}

const args = (...more) => parseArgs(['--workspace', IDS.workspace, '--agent', IDS.agent, '--questions', QUESTIONS_FILE, '--events-uri', URI, '--output', OUTPUT_FILE, ...more]);
const everything = (world) => [...world.out, ...world.err, world.files.get(OUTPUT_FILE) ?? ''].join('\n');
const leaks = (world) => [...Object.values(CANARIES), ...Object.values(TOKENS), ...QUESTIONS].filter((canary) => everything(world).includes(canary));

test('a whole run over services full of canaries prints and writes none of them: no answer, query, value, instruction, question or token', async () => {
  const world = makeWorld({ questionsText: lines(...QUESTIONS) });
  const done = await runMeasurement(args('--allowed-models', IDS.modelA), wire(world));
  assert.equal(done.exitCode, 0, world.err.join('\n'));
  assert.equal(world.asks.length, 3);
  assert.deepEqual(leaks(world), []);
  const file = JSON.parse(world.files.get(OUTPUT_FILE));
  assert.deepEqual(file.questions.map((q) => [q.id, q.toolCalls, q.daxQueries]), [['q1', 1, 1], ['q2', 1, 1], ['q3', 1, 1]]);
  assert.match(world.out.join('\n'), /^q1 +/m);
});

test('the sign-in goes to Microsoft’s services in the header of the request and nowhere else, and every question is sent exactly once', async () => {
  const world = makeWorld({ questionsText: lines(...QUESTIONS) });
  const sent = [];
  const io = wire(world);
  const fetchThrough = services(world);
  const traced = async (url, init) => { sent.push({ url: String(url), headers: init?.headers ?? {}, body: init?.body }); return fetchThrough(url, init); };
  const token = (resource) => (resource.includes('fabric.microsoft.com') ? TOKENS.fabric : resource.includes('powerbi') ? TOKENS.powerbi : TOKENS.kusto);
  const clock = { sleep: world.io.sleep, now: world.io.now };
  const traceIo = { ...io, route: createRoute({ fetch: traced, token, ...clock }), events: createEventsReader({ queryUri: URI, database: 'Capacity Utilization', token: () => TOKENS.kusto, fetch: traced, ...clock }) };
  assert.equal((await runMeasurement(args('--allow-all-models'), traceIo)).exitCode, 0, world.err.join('\n'));
  for (const call of sent) {
    assert.ok(!call.url.includes('TOKEN-CANARY'), 'a token is not in an address');
    assert.ok(!String(call.body ?? '').includes('TOKEN-CANARY'), 'a token is not in a body');
    assert.match(new URL(call.url).hostname, /(^|\.)(microsoft\.com|windows\.net)$/);
  }
  const questionsSent = sent.filter((call) => call.url.startsWith(`${BASE}/responses`));
  assert.equal(questionsSent.length, 3);
  assert.deepEqual(questionsSent.map((call) => JSON.parse(call.body).input), QUESTIONS);
  assert.ok(sent.filter((call) => call.url.endsWith('/v1/rest/query')).every((call) => JSON.parse(call.body).properties.Options.request_readonly === true), 'every query of the accelerator is a read');
  assert.ok(sent.filter((call) => call.url.endsWith('/v1/rest/query')).every((call) => call.headers.Authorization === `Bearer ${TOKENS.kusto}`));
});

test('what the services say when they refuse is not repeated: a failed question, an unreadable definition and a refused route', async () => {
  const failing = makeWorld({ questionsText: lines(...QUESTIONS) });
  const failed = (i, question) => (i === 1 ? reply({ error: { code: 'server_error', message: `${CANARIES.serviceError} ${question} ${CANARIES.value}` } }, 500) : new Response(answerStream(question, IDS.modelA), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
  const hidden = () => reply({ errorCode: 'InsufficientPrivileges', message: `${CANARIES.serviceError} ${CANARIES.instructions}` }, 403);
  const done = await runMeasurement(args('--allow-all-models'), wire(failing, { answer: failed, definition: hidden }));
  assert.equal(done.exitCode, 1);
  assert.deepEqual(leaks(failing), []);
  assert.match(failing.err.join('\n'), /q2: The route answered HTTP 500\./);
  assert.match(failing.err.join('\n'), /HTTP 403 \(InsufficientPrivileges\)/);

  const refused = makeWorld({ questionsText: lines(...QUESTIONS) });
  const gone = () => reply({ error: { message: `${CANARIES.serviceError} ${CANARIES.answer}` } }, 404);
  assert.equal((await runMeasurement(args('--allow-all-models'), wire(refused, { answer: gone }))).exitCode, 1);
  assert.deepEqual(leaks(refused), []);
  assert.match(refused.err.join('\n'), /HTTP 404/);
  assert.match(refused.err.join('\n'), /What was tried/);
});

test('a run talks to Fabric, to the cluster and the workload host that the services name, and to the accelerator: never to the address that Fabric names in the Location of a definition', async () => {
  const world = makeWorld({ questionsText: lines(...QUESTIONS) });
  // What a live dry run showed: 202, a Location on a regional host of the tenant, the same operation in x-ms-operation-id, and Retry-After 20.
  const regional = 'regional-redirect-1.analysis.windows.net';
  const operation = 'a1b2c3d4-e5f6-4a1b-8c2d-0e3f4a5b6c7d';
  const polled = [];
  const fetchThrough = services(world, {
    definition: () => reply(null, 202, { location: `https://${regional}/v1/operations/${operation}`, 'retry-after': '20', 'x-ms-operation-id': operation }),
    operations: (target) => { polled.push(target); return target.endsWith('/result') ? reply(DEFINITION) : reply({ status: 'Succeeded' }); },
  });
  const sent = [];
  const traced = async (url, init) => { sent.push({ url: String(url), authorization: init?.headers?.Authorization ?? '' }); return fetchThrough(url, init); };
  const token = (resource) => (resource.includes('fabric.microsoft.com') ? TOKENS.fabric : resource.includes('powerbi') ? TOKENS.powerbi : TOKENS.kusto);
  const clock = { sleep: world.io.sleep, now: world.io.now };
  const io = { ...world.io, route: createRoute({ fetch: traced, token, ...clock }), events: createEventsReader({ queryUri: URI, database: 'Capacity Utilization', token: () => TOKENS.kusto, fetch: traced, ...clock }), me: IDS.me };

  assert.equal((await runMeasurement(args('--allowed-models', IDS.modelA), io)).exitCode, 0, world.err.join('\n'));
  assert.deepEqual(polled, [`https://api.fabric.microsoft.com/v1/operations/${operation}`, `https://api.fabric.microsoft.com/v1/operations/${operation}/result`], 'the definition is waited for at Fabric, by the id of its operation');
  const hosts = [...new Set(sent.map((call) => new URL(call.url).hostname))].sort();
  assert.deepEqual(hosts, ['abc-123.z1.kusto.fabric.microsoft.com', 'api.fabric.microsoft.com', 'cluster-1.analysis.windows.net', 'workload-9.pbidedicated.windows.net']);
  assert.ok(!hosts.includes(regional), 'the host that Location names is never requested');
  const bearer = (host) => sent.filter((call) => new URL(call.url).hostname === host);
  const onFabric = bearer('api.fabric.microsoft.com');
  const restApi = onFabric.filter((call) => new URL(call.url).pathname.startsWith('/v1/'));
  const discovery = onFabric.filter((call) => new URL(call.url).pathname.startsWith('/powerbi/globalservice/'));
  assert.equal(restApi.length + discovery.length, onFabric.length, 'Fabric is asked for its REST API and for the cluster, nothing else');
  assert.ok(restApi.length >= 4 && restApi.every((call) => call.authorization === `Bearer ${TOKENS.fabric}`), 'the REST API of Fabric gets the Fabric token only');
  assert.ok(['cluster-1.analysis.windows.net', 'workload-9.pbidedicated.windows.net'].every((host) => bearer(host).length > 0), 'the cluster and the workload host are asked');
  assert.ok([...discovery, ...bearer('cluster-1.analysis.windows.net'), ...bearer('workload-9.pbidedicated.windows.net')].every((call) => call.authorization === `Bearer ${TOKENS.powerbi}`), 'the cluster, the workload host and the discovery of the cluster get the Power BI token only');
  assert.ok(bearer('abc-123.z1.kusto.fabric.microsoft.com').every((call) => call.authorization === `Bearer ${TOKENS.kusto}`), 'the accelerator gets the Kusto token only');
  assert.deepEqual(leaks(world), []);
});
