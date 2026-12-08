import test from 'node:test';
import assert from 'node:assert/strict';
import { API_VERSION, RouteError, createRoute } from '../scripts/lib/measure-route.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const WS_MODELS = '12121212-1212-4212-8212-121212121212';
const AGENT = '22222222-2222-4222-8222-222222222222';
const CAP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CAP_MODELS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MODEL_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MODEL_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const FABRIC_TOKEN = 'fabric-token-secret';
const PBI_TOKEN = 'powerbi-token-secret';
const CLUSTER = 'https://cluster-1.analysis.windows.net';
const HOST = 'workload-9.pbidedicated.windows.net';
const BASE = `https://${HOST}/webapi/capacities/${CAP}/workloads/ML/AISkill/Automatic/v1/workspaces/${WS}/artifacts/${AGENT}`;
// What must never come out of the route, whatever the service sends.
const CANARIES = { answer: 'ANSWER-CANARY-7731', dax: 'DAX-CANARY-4417', nlq: 'NLQ-CANARY-9023', modelName: 'MODEL-NAME-CANARY-5521', instructions: 'INSTRUCTIONS-CANARY-1188', question: 'QUESTION-CANARY-6642', error: 'ERROR-TEXT-CANARY-3375' };

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const sseResponse = (text, status = 200) => new Response(text, { status, headers: { 'content-type': 'text/event-stream' } });
const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const call = (n, name, args) => ({ id: `fc_${n}`, type: 'function_call', name, call_id: `call_${n}`, status: 'completed', arguments: JSON.stringify(args) });
const execute = (n, model = MODEL_A) => call(n, 'askPBI.tool.execute', { datasource_name: CANARIES.modelName, datasource_type: 'SemanticModel', datasource_artifact_id: model, datasource_workspace_id: WS, natural_language_query: CANARIES.nlq, code: `EVALUATE ROW("x", "${CANARIES.dax}")`, result_file_name: 'r.csv' });

// The stream of an answer, shaped as the service sends it: a comment, the response created, the items twice (added with empty arguments, then done), text deltas, completed, [DONE].
function stream(items, { terminal = 'response.completed', status = 'completed', error } = {}) {
  const lines = [': keep-alive\n\n', frame('response.created', { type: 'response.created', response: { id: 'resp_1', status: 'queued', instructions: CANARIES.instructions, input: CANARIES.question, usage: null } })];
  items.forEach((item, i) => {
    lines.push(frame('response.output_item.added', { type: 'response.output_item.added', item: { ...item, arguments: '{}' }, output_index: i }));
    lines.push(frame('response.output_item.done', { type: 'response.output_item.done', item, output_index: i }));
  });
  lines.push(frame('response.output_text.delta', { type: 'response.output_text.delta', delta: CANARIES.answer }));
  if (terminal) lines.push(frame(terminal, { type: terminal, response: { id: 'resp_1', status, output_text: CANARIES.answer, output: items, error, usage: { input_tokens: 1, output_tokens: 1 } } }));
  lines.push('data: [DONE]\n\n');
  return lines.join('');
}

// A service that answers by what was asked: the first handler that matches is used, and every request is kept.
function service(handlers) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const entry = { url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body === undefined ? undefined : JSON.parse(init.body) };
    calls.push(entry);
    for (const [matches, answer] of handlers) {
      if (!matches(entry)) continue;
      const result = typeof answer === 'function' ? answer(entry) : answer;
      if (result instanceof Error) throw result;
      return result;
    }
    throw new Error(`unexpected request ${entry.method} ${entry.url}`);
  };
  const waits = [];
  const route = createRoute({ fetch, token: (resource) => (resource.includes('fabric') ? FABRIC_TOKEN : PBI_TOKEN), sleep: async (ms) => { waits.push(ms); } });
  return { route, calls, waits };
}
const at = (method, url) => (entry) => entry.method === method && entry.url === url;
const startsWith = (method, prefix) => (entry) => entry.method === method && entry.url.startsWith(prefix);

const workload = [
  [at('GET', 'https://api.fabric.microsoft.com/powerbi/globalservice/v201606/clusterDetails'), () => json({ clusterUrl: `${CLUSTER}/` })],
  [at('POST', `${CLUSTER}/metadata/v201606/generatemwctokenv2`), () => json({ TargetUriHost: HOST, Token: 'not-used' })],
];

// ---- the workspace and the agent ----
test('a workspace is found by its id with one read, or by its name, whatever its letter case, through the pages of the list, and its capacity comes with it', async () => {
  const byId = service([[at('GET', `https://api.fabric.microsoft.com/v1/workspaces/${WS}`), () => json({ id: WS, displayName: 'Sales', capacityId: CAP.toUpperCase() })]]);
  assert.deepEqual(await byId.route.resolveWorkspace(WS.toUpperCase()), { id: WS, name: 'Sales', capacityId: CAP });
  assert.equal(byId.calls[0].headers.Authorization, `Bearer ${FABRIC_TOKEN}`);

  const byName = service([
    [at('GET', 'https://api.fabric.microsoft.com/v1/workspaces'), () => json({ value: [{ id: 'x', displayName: 'Other' }], continuationToken: 'next page' })],
    [at('GET', 'https://api.fabric.microsoft.com/v1/workspaces?continuationToken=next%20page'), () => json({ value: [{ id: WS, displayName: 'Sales', capacityId: CAP }] })],
  ]);
  assert.deepEqual(await byName.route.resolveWorkspace('sales'), { id: WS, name: 'Sales', capacityId: CAP });
  assert.equal(byName.calls.length, 2);

  const noCapacity = service([[at('GET', `https://api.fabric.microsoft.com/v1/workspaces/${WS}`), () => json({ id: WS, displayName: 'Sales' })]]);
  assert.equal((await noCapacity.route.resolveWorkspace(WS)).capacityId, null);
});

test('a workspace that is not found, that is named twice, or that the sign-in is refused for, is said so, without guessing', async () => {
  await assert.rejects(service([[at('GET', 'https://api.fabric.microsoft.com/v1/workspaces'), () => json({ value: [{ id: 'x', displayName: 'Other' }] })]]).route.resolveWorkspace('Sales'), /No workspace called "Sales" is visible to you \(1 workspace listed\)/);
  await assert.rejects(service([[at('GET', 'https://api.fabric.microsoft.com/v1/workspaces'), () => json({ value: [{ id: WS, displayName: 'Sales' }, { id: WS_MODELS, displayName: 'SALES' }] })]]).route.resolveWorkspace('sales'), /2 workspaces are called "sales": use the id of the one you mean/);
  await assert.rejects(service([[() => true, () => json({ errorCode: 'Unauthorized' }, 401)]]).route.resolveWorkspace(WS), /Fabric did not accept your sign-in \(HTTP 401\).*az login/);
  await assert.rejects(service([[() => true, () => json({ errorCode: 'InsufficientPrivileges' }, 403)]]).route.resolveWorkspace(WS), /cannot read the workspace.*\(HTTP 403\)/);
  await assert.rejects(service([[() => true, () => json({ errorCode: 'WorkspaceNotFound' }, 404)]]).route.resolveWorkspace(WS), /was not found, or you cannot see it \(HTTP 404\)/);
});

test('a data agent is found in its workspace by id or by name, and it has to be a data agent', async () => {
  const items = `https://api.fabric.microsoft.com/v1/workspaces/${WS}/items`;
  const byId = service([[at('GET', `${items}/${AGENT}`), () => json({ id: AGENT, displayName: 'Sales agent', type: 'DataAgent' })]]);
  assert.deepEqual(await byId.route.resolveAgent(WS, AGENT), { id: AGENT, name: 'Sales agent' });
  const byName = service([[at('GET', `${items}?type=DataAgent`), () => json({ value: [{ id: AGENT, displayName: 'Sales Agent', type: 'DataAgent' }, { id: 'other', displayName: 'Another', type: 'DataAgent' }] })]]);
  assert.deepEqual(await byName.route.resolveAgent(WS, 'sales agent'), { id: AGENT, name: 'Sales Agent' });
  await assert.rejects(service([[at('GET', `${items}/${AGENT}`), () => json({ id: AGENT, displayName: 'A report', type: 'Report' })]]).route.resolveAgent(WS, AGENT), /is a Report, not a data agent/);
  await assert.rejects(byName.route.resolveAgent(WS, 'nothing'), /No data agent called "nothing" is visible to you in that workspace/);
});

// ---- the models of the agent ----
const part = (path, body) => ({ path, payload: Buffer.from(JSON.stringify(body)).toString('base64'), payloadType: 'InlineBase64' });
const definition = { definition: { parts: [
  part('Files/Config/data_agent.json', { $schema: '2.1.0' }),
  part('Files/Config/draft/stage_config.json', { aiInstructions: CANARIES.instructions }),
  part('Files/Config/draft/semantic_model-Sales/datasource.json', { artifactId: MODEL_A.toUpperCase(), workspaceId: WS_MODELS, type: 'semantic_model', displayName: CANARIES.modelName }),
  part('Files/Config/draft/lakehouse_tables-Files/datasource.json', { artifactId: MODEL_B, workspaceId: WS, type: 'lakehouse_tables' }),
  part('Files/Config/published/semantic_model-Sales/datasource.json', { artifactId: MODEL_B, workspaceId: WS_MODELS, type: 'semantic_model' }),
  part('.platform', {}),
] } };
const definitionUrl = `https://api.fabric.microsoft.com/v1/workspaces/${WS}/dataAgents/${AGENT}/getDefinition`;

test('the semantic models of an agent are read from its definition, for the stage that is asked, and the other kinds of source are only counted', async () => {
  const { route, calls } = service([[at('POST', definitionUrl), () => json(definition)]]);
  assert.deepEqual(await route.dataSources({ workspaceId: WS, agentId: AGENT, stage: 'draft' }), { ok: true, semanticModels: [{ id: MODEL_A, workspaceId: WS_MODELS }], otherSources: 1 });
  assert.deepEqual(await route.dataSources({ workspaceId: WS, agentId: AGENT, stage: 'published' }), { ok: true, semanticModels: [{ id: MODEL_B, workspaceId: WS_MODELS }], otherSources: 0 });
  assert.equal(calls[0].headers.Authorization, `Bearer ${FABRIC_TOKEN}`);
});

// What the service sent in a live dry run: a 202 whose Location names a regional host of the tenant (the host varies by tenant and region), the same operation in x-ms-operation-id, and Retry-After 20.
const OPERATION = 'a1b2c3d4-e5f6-4a1b-8c2d-0e3f4a5b6c7d';
const OTHER_OPERATION = '9f8e7d6c-5b4a-4d3c-8b2a-1f0e9d8c7b6a';
const OPERATIONS = 'https://api.fabric.microsoft.com/v1/operations';
const REGIONAL = 'https://regional-redirect-1.analysis.windows.net';
const accepted = (headers = {}) => json(null, 202, { location: `${REGIONAL}/v1/operations/${OPERATION}`, 'retry-after': '20', 'x-ms-operation-id': OPERATION, ...headers });
const requests = (calls) => calls.map((entry) => `${entry.method} ${entry.url}`);
const definitionOf = (route) => route.dataSources({ workspaceId: WS, agentId: AGENT, stage: 'draft' });

test('a definition that Fabric prepares in the background is waited for at Fabric’s own address, by the id of its operation, as long as Fabric asks: the address that Location names is never fetched', async () => {
  const states = [json({ status: 'Running' }), json({ status: 'Succeeded' })];
  const { route, calls, waits } = service([
    [at('POST', definitionUrl), () => accepted()],
    [at('GET', `${OPERATIONS}/${OPERATION}`), () => states.shift()],
    [at('GET', `${OPERATIONS}/${OPERATION}/result`), () => json(definition)],
  ]);
  const result = await definitionOf(route);
  assert.equal(result.ok, true);
  assert.deepEqual(waits, [20_000, 20_000], 'Retry-After 20 is honoured, and kept while the state says nothing else');
  assert.deepEqual(requests(calls), [`POST ${definitionUrl}`, `GET ${OPERATIONS}/${OPERATION}`, `GET ${OPERATIONS}/${OPERATION}`, `GET ${OPERATIONS}/${OPERATION}/result`]);
  assert.ok(calls.every((entry) => entry.headers.Authorization === `Bearer ${FABRIC_TOKEN}`));
  assert.ok(calls.every((entry) => new URL(entry.url).hostname === 'api.fabric.microsoft.com'), 'the token goes only to api.fabric.microsoft.com');
});

test('the operation is named by x-ms-operation-id, or else by a Location whose path is exactly /v1/operations/<id>; whatever host the Location has, it is never fetched', async () => {
  const run = async (headers) => {
    const { route, calls } = service([
      [at('POST', definitionUrl), () => json(null, 202, headers)],
      [startsWith('GET', `${OPERATIONS}/`), (entry) => (entry.url.endsWith('/result') ? json(definition) : json({ status: 'Succeeded' }))],
    ]);
    return { result: await definitionOf(route), polled: calls.filter((entry) => entry.method === 'GET').map((entry) => entry.url), hosts: [...new Set(calls.map((entry) => new URL(entry.url).hostname))] };
  };
  const cases = [
    ['the header alone', { 'x-ms-operation-id': OPERATION }, OPERATION],
    ['the header in capitals', { 'x-ms-operation-id': OPERATION.toUpperCase() }, OPERATION],
    ['the header and a Location on a regional host', { 'x-ms-operation-id': OPERATION, location: `${REGIONAL}/v1/operations/${OPERATION}` }, OPERATION],
    ['the header and a Location that names another operation: the header wins', { 'x-ms-operation-id': OPERATION, location: `${REGIONAL}/v1/operations/${OTHER_OPERATION}` }, OPERATION],
    ['a header that is not an id, and a Location on a regional host', { 'x-ms-operation-id': 'op-1', location: `${REGIONAL}/v1/operations/${OTHER_OPERATION}` }, OTHER_OPERATION],
    ['a Location alone, on a host that is not Microsoft’s', { location: `https://evil.example/v1/operations/${OTHER_OPERATION}` }, OTHER_OPERATION],
    ['a Location alone, with a query', { location: `${REGIONAL}/v1/operations/${OTHER_OPERATION}?api-version=1` }, OTHER_OPERATION],
    ['a Location alone, relative', { location: `/v1/operations/${OTHER_OPERATION}` }, OTHER_OPERATION],
  ];
  for (const [what, headers, id] of cases) {
    const { result, polled, hosts } = await run(headers);
    assert.equal(result.ok, true, what);
    assert.deepEqual(polled, [`${OPERATIONS}/${id}`, `${OPERATIONS}/${id}/result`], what);
    assert.deepEqual(hosts, ['api.fabric.microsoft.com'], `${what}: nothing is requested anywhere else`);
  }
});

test('a 202 that does not say which operation to wait for is not followed, and nothing but the one request is made', async () => {
  const none = [
    {},
    { 'x-ms-operation-id': 'op-1' },
    { location: `${REGIONAL}/v1/operations/op-1` },
    { location: `${REGIONAL}/v1/operations/${OPERATION}/result` },
    { location: `${REGIONAL}/v1/other/${OPERATION}` },
    { location: `${REGIONAL}/operations/${OPERATION}` },
    { location: `${REGIONAL}/v1/operations/` },
    { location: 'not an address' },
  ];
  for (const headers of none) {
    const { route, calls, waits } = service([[at('POST', definitionUrl), () => json(null, 202, headers)]]);
    const result = await definitionOf(route);
    assert.equal(result.ok, false, JSON.stringify(headers));
    assert.match(result.reason, /did not say which operation to wait for/);
    assert.equal(calls.length, 1, JSON.stringify(headers));
    assert.deepEqual(waits, []);
  }
});

test('the wait has an end and says why it ended: Retry-After is kept to 20 s, an operation that failed or never finishes, a state or a result that cannot be read', async () => {
  const operation = `${OPERATIONS}/${OPERATION}`;
  const world = (headers, state, result = () => json(definition)) => service([
    [at('POST', definitionUrl), () => accepted(headers)],
    [at('GET', operation), state],
    [at('GET', `${operation}/result`), result],
  ]);
  const done = () => json({ status: 'Succeeded' });

  const long = world({ 'retry-after': '120' }, done);
  assert.equal((await definitionOf(long.route)).ok, true);
  assert.deepEqual(long.waits, [20_000], 'what Fabric asks for beyond 20 s is not waited');
  const quiet = world({ 'retry-after': '' }, done);
  await definitionOf(quiet.route);
  assert.deepEqual(quiet.waits, [2000], 'when Fabric does not say, a short pause');
  const states = [json({ status: 'Running' }, 200, { 'retry-after': '5' }), json({ status: 'NotStarted' }), done()];
  const asked = world({}, () => states.shift());
  await definitionOf(asked.route);
  assert.deepEqual(asked.waits, [20_000, 5000, 5000], 'a state can ask for another pause, which is kept until it asks for another');

  const failed = world({}, () => json({ status: 'Failed', error: { message: CANARIES.error } }));
  assert.deepEqual(await definitionOf(failed.route), { ok: false, reason: 'Fabric could not prepare the definition of the agent.' });
  const odd = world({}, () => json({ status: 'Cancelled' }));
  assert.deepEqual(await definitionOf(odd.route), { ok: false, reason: 'Fabric did not finish preparing the definition of the agent.' });

  const endless = world({}, () => json({ status: 'Running' }));
  const slow = await definitionOf(endless.route);
  assert.deepEqual(slow, { ok: false, reason: 'Fabric was still preparing the definition of the agent when the tool stopped waiting for it.' });
  assert.ok(endless.waits.length > 0 && endless.waits.length <= 60, 'at most 60 polls');
  assert.ok(endless.waits.reduce((sum, ms) => sum + ms, 0) <= 600_000, 'at most ten minutes of waiting');
  assert.equal(endless.calls.filter((entry) => entry.url === operation).length, endless.waits.length, 'one read of the state after each wait');
  assert.equal(endless.calls.some((entry) => entry.url.endsWith('/result')), false, 'the result of an operation that did not finish is not asked for');

  const lost = world({}, () => json({ errorCode: 'OperationNotFound', message: CANARIES.error }, 404));
  assert.deepEqual(await definitionOf(lost.route), { ok: false, reason: 'Fabric answered HTTP 404 (OperationNotFound) when asked for the definition of the agent.' });
  const refused = world({}, done, () => json({ errorCode: 'InsufficientPrivileges', message: CANARIES.error }, 403));
  assert.deepEqual(await definitionOf(refused.route), { ok: false, reason: 'Fabric answered HTTP 403 (InsufficientPrivileges) when asked for the definition of the agent.' });
});

test('a definition that cannot be read is not an error of the run but a result: the reason is given, so that the caller can decide what an allow-list means then', async () => {
  const refusal = service([[at('POST', definitionUrl), () => json({ errorCode: 'InsufficientPrivileges', message: CANARIES.error }, 403)]]);
  const result = await refusal.route.dataSources({ workspaceId: WS, agentId: AGENT, stage: 'draft' });
  assert.deepEqual(result, { ok: false, reason: 'Fabric answered HTTP 403 (InsufficientPrivileges) when asked for the definition of the agent.' });
  const odd = service([[at('POST', definitionUrl), () => json({ nothing: true })]]);
  assert.equal((await odd.route.dataSources({ workspaceId: WS, agentId: AGENT, stage: 'draft' })).ok, false);
});

test('a definition in a form that is not understood is unreadable, never an agent with no models: an allow-list must not be passed because the parts were not recognised', async () => {
  const oldForm = service([[at('POST', definitionUrl), () => json({ definition: { parts: [part('DataAgentV1.json', { executionState: 'x' }), part('.platform', {})] } })]]);
  const unknown = await oldForm.route.dataSources({ workspaceId: WS, agentId: AGENT, stage: 'draft' });
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /not in the form this tool reads/);

  const noStage = service([[at('POST', definitionUrl), () => json({ definition: { parts: [part('Files/Config/data_agent.json', {}), part('Files/Config/draft/stage_config.json', {})] } })]]);
  const unpublished = await noStage.route.dataSources({ workspaceId: WS, agentId: AGENT, stage: 'published' });
  assert.deepEqual([unpublished.ok, unpublished.kind], [false, 'no-stage']);
  assert.match(unpublished.reason, /has no published stage/);

  // An agent that has a stage and no data source is one with no models: that is a result.
  assert.deepEqual(await noStage.route.dataSources({ workspaceId: WS, agentId: AGENT, stage: 'draft' }), { ok: true, semanticModels: [], otherSources: 0 });
});

test('a data source that cannot be read is unreadable too: a part that is not inline, not JSON, or a semantic model whose ids are not GUIDs would otherwise read as no model at all', async () => {
  const draft = (extra) => service([[at('POST', definitionUrl), () => json({ definition: { parts: [part('Files/Config/draft/stage_config.json', {}), extra] } })]]);
  const read = (parts) => draft(parts).route.dataSources({ workspaceId: WS, agentId: AGENT, stage: 'draft' });
  const source = 'Files/Config/draft/semantic_model-x/datasource.json';
  const broken = await read({ path: source, payload: Buffer.from('{not json').toString('base64'), payloadType: 'InlineBase64' });
  assert.equal(broken.ok, false);
  assert.match(broken.reason, /A data source of the agent could not be read from its definition/);
  assert.equal((await read({ path: source, payload: 'aHR0cHM6Ly9leGFtcGxl', payloadType: 'LinkedFile' })).ok, false);
  assert.equal((await read(part(source, { artifactId: 'not-a-guid', workspaceId: WS, type: 'semantic_model' }))).ok, false);
  assert.equal((await read(part(source, [1, 2]))).ok, false, 'a data source that is not an object');
  assert.deepEqual(await read(part(source, { artifactId: MODEL_A, workspaceId: WS, type: 'lakehouse_tables' })), { ok: true, semanticModels: [], otherSources: 1 });
});

// ---- the route to the agent ----
test('the workload host is found the way the SDK does it outside a notebook: the cluster, then the workload host of the capacity, with the Power BI token', async () => {
  const { route, calls } = service(workload);
  assert.equal(await route.workloadBase({ workspaceId: WS, agentId: AGENT, capacityId: CAP }), BASE);
  assert.equal(calls[0].headers.Authorization, `Bearer ${PBI_TOKEN}`);
  assert.deepEqual(calls[1].body, { capacityObjectId: CAP, workspaceObjectId: WS, workloadType: 'ML' });
  assert.equal(calls[1].headers.Authorization, `Bearer ${PBI_TOKEN}`);
});

test('a token goes only to a Microsoft address: a cluster or a host that is not one is refused before anything is sent to it', async () => {
  const wrongCluster = service([[at('GET', 'https://api.fabric.microsoft.com/powerbi/globalservice/v201606/clusterDetails'), () => json({ clusterUrl: 'https://cluster.example.org' })]]);
  await assert.rejects(wrongCluster.route.workloadBase({ workspaceId: WS, agentId: AGENT, capacityId: CAP }), /cluster address .* is not a Microsoft one/);
  assert.equal(wrongCluster.calls.length, 1);
  for (const host of ['evil.example.org', '10.0.0.5', `${HOST}:8443`, `user@${HOST}`, `${HOST}/path`]) {
    const wrongHost = service([workload[0], [at('POST', `${CLUSTER}/metadata/v201606/generatemwctokenv2`), () => json({ TargetUriHost: host })]]);
    await assert.rejects(wrongHost.route.workloadBase({ workspaceId: WS, agentId: AGENT, capacityId: CAP }), /workload host .* is not a Microsoft one/, host);
  }
  const noHost = service([workload[0], [at('POST', `${CLUSTER}/metadata/v201606/generatemwctokenv2`), () => json({})]]);
  await assert.rejects(noHost.route.workloadBase({ workspaceId: WS, agentId: AGENT, capacityId: CAP }), (error) => error instanceof RouteError && /did not name a workload host/.test(error.message) && /What was tried/.test(error.message));
});

test('the answer is asked for in the way that worked: the Responses route of the agent, the Power BI token, the stage in a header, the question as input and nothing else', async () => {
  const { route, calls } = service([[startsWith('POST', `${BASE}/responses`), () => sseResponse(stream([execute(1)]))]]);
  const summary = await route.ask({ base: BASE, question: CANARIES.question, stage: 'draft' });
  assert.equal(calls[0].url, `${BASE}/responses?api-version=${API_VERSION}`);
  assert.equal(API_VERSION, '2024-05-01-preview');
  assert.equal(calls[0].headers.Authorization, `Bearer ${PBI_TOKEN}`);
  assert.equal(calls[0].headers['x-ms-ai-aiskill-stage'], 'sandbox');
  assert.equal(calls[0].headers['x-ms-ai-assistant-scenario'], 'aiskill');
  assert.match(calls[0].headers.ActivityId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(calls[0].body).sort(), ['input', 'model']);
  assert.equal(calls[0].body.input, CANARIES.question);
  assert.deepEqual(summary, { ok: true, httpStatus: 200, status: 'completed', toolCalls: 1, models: [MODEL_A] });
  const published = service([[startsWith('POST', `${BASE}/responses`), () => sseResponse(stream([]))]]);
  await published.route.ask({ base: BASE, question: 'q', stage: 'published' });
  assert.equal(published.calls[0].headers['x-ms-ai-aiskill-stage'], 'production');
});

test('the DAX queries of an answer are counted by their calls, once each, however many times the stream shows them, and the models they name are collected', async () => {
  const items = [call(0, 'askPBI.initialize', {}), call(0.5, 'trace.analyze_semantic_model', { datasource_artifact_id: MODEL_B }), execute(1, MODEL_A), execute(2, MODEL_A.toUpperCase()), execute(3, MODEL_B), call(4, 'trace.VisualizeDataset', {})];
  const { route } = service([[startsWith('POST', `${BASE}/responses`), () => sseResponse(stream(items))]]);
  const summary = await route.ask({ base: BASE, question: 'q', stage: 'draft' });
  assert.equal(summary.toolCalls, 3);
  assert.deepEqual(summary.models.sort(), [MODEL_A, MODEL_B]);
});

test('an answer is read whatever its line endings and however it is chunked, and a call whose arguments cannot be read still counts', async () => {
  const body = stream([execute(1), { ...call(2, 'askPBI.tool.execute', {}), arguments: '{not json' }, { ...call(3, 'askPBI.tool.execute', {}), arguments: { datasource_artifact_id: MODEL_B.toUpperCase(), code: CANARIES.dax } }]).replace(/\n/g, '\r\n');
  const chunks = body.match(/[\s\S]{1,37}/g);
  const pieces = new ReadableStream({ start(controller) { chunks.forEach((chunk) => controller.enqueue(new TextEncoder().encode(chunk))); controller.close(); } });
  const { route } = service([[startsWith('POST', `${BASE}/responses`), () => new Response(pieces, { status: 200, headers: { 'content-type': 'text/event-stream' } })]]);
  const summary = await route.ask({ base: BASE, question: 'q', stage: 'draft' });
  assert.deepEqual([summary.ok, summary.toolCalls, summary.models.sort()], [true, 3, [MODEL_A, MODEL_B]], 'arguments that come as an object are read as well');
  assert.ok(!JSON.stringify(summary).includes(CANARIES.dax));
});

test('an answer in one JSON document is read like the stream, and one that is still being made is asked about until it is done, but not for ever', async () => {
  const done = { id: 'resp_9', status: 'completed', output_text: CANARIES.answer, output: [execute(1)] };
  const direct = service([[startsWith('POST', `${BASE}/responses`), () => json(done)]]);
  assert.deepEqual(await direct.route.ask({ base: BASE, question: 'q', stage: 'draft' }), { ok: true, httpStatus: 200, status: 'completed', toolCalls: 1, models: [MODEL_A] });

  const states = [json({ id: 'resp_9', status: 'in_progress', output: [] }), json(done)];
  const slow = service([
    [startsWith('POST', `${BASE}/responses`), () => json({ id: 'resp_9', status: 'queued', output: [] })],
    [at('GET', `${BASE}/responses/resp_9?api-version=${API_VERSION}`), () => states.shift()],
  ]);
  const summary = await slow.route.ask({ base: BASE, question: 'q', stage: 'draft' });
  assert.equal(summary.ok, true);
  assert.equal(summary.toolCalls, 1);
  assert.deepEqual(slow.waits, [3000, 3000]);

  // One that never gets done is given up after the 280 s that a question is given: on a clock that the waits move.
  let clock = 0;
  const handlers = [[startsWith('POST', `${BASE}/responses`), () => json({ id: 'resp_9', status: 'queued', output: [] })], [startsWith('GET', `${BASE}/responses/resp_9`), () => json({ id: 'resp_9', status: 'in_progress', output: [] })]];
  const calls = [];
  const fetch = async (url, init = {}) => { calls.push(init.method); return handlers.find(([matches]) => matches({ method: init.method, url: String(url) }))[1](); };
  const never = createRoute({ fetch, token: () => 't', sleep: async (ms) => { clock += ms; }, now: () => clock });
  const gaveUp = await never.ask({ base: BASE, question: 'q', stage: 'draft' });
  assert.deepEqual([gaveUp.ok, gaveUp.status, gaveUp.reason], [false, 'in_progress', 'The answer did not complete (in_progress).']);
  assert.ok(clock >= 280_000 && clock < 290_000, `gave up after ${clock} ms`);
  assert.equal(calls.filter((method) => method === 'POST').length, 1, 'the question was sent once');
});

test('an answer that failed, or that stopped before it was complete, is a question that did not work, with the code of the failure and nothing of what the service wrote', async () => {
  const failed = service([[startsWith('POST', `${BASE}/responses`), () => sseResponse(stream([execute(1)], { terminal: 'response.failed', status: 'failed', error: { code: 'rate_limit_exceeded', message: CANARIES.error } }))]]);
  const result = await failed.route.ask({ base: BASE, question: 'q', stage: 'draft' });
  assert.deepEqual(result, { ok: false, httpStatus: 200, status: 'failed', toolCalls: 1, models: [MODEL_A], reason: 'The agent answered with a failure (rate_limit_exceeded).' });
  const cut = service([[startsWith('POST', `${BASE}/responses`), () => sseResponse(stream([execute(1)], { terminal: null }))]]);
  assert.match((await cut.route.ask({ base: BASE, question: 'q', stage: 'draft' })).reason, /ended before the answer was complete/);
  const weird = service([[startsWith('POST', `${BASE}/responses`), () => sseResponse(stream([], { terminal: 'response.failed', status: 'failed', error: { code: `has spaces and ${CANARIES.error}`, message: 'x' } }))]]);
  assert.equal((await weird.route.ask({ base: BASE, question: 'q', stage: 'draft' })).reason, 'The agent answered with a failure.');
});

test('a refusal of the route says what was tried, that it is the route of the SDK and may have changed, and what to do: 401, 403, 404 and 410', async () => {
  const refused = async (status, body = { error: { message: CANARIES.error } }) => service([[startsWith('POST', `${BASE}/responses`), () => json(body, status)]]).route.ask({ base: BASE, question: 'q', stage: 'draft' }).catch((error) => error);
  const e404 = await refused(404);
  assert.ok(e404 instanceof RouteError);
  assert.equal(e404.status, 404);
  assert.match(e404.message, /HTTP 404/);
  assert.match(e404.message, /What was tried/);
  assert.match(e404.message, /clusterDetails/);
  assert.match(e404.message, /generatemwctokenv2/);
  assert.match(e404.message, /AISkill\/Automatic\/v1\/workspaces\/<workspace>\/artifacts\/<agent>\/responses/);
  assert.match(e404.message, /Fabric data agent SDK/);
  assert.match(e404.message, /not a documented API and may have changed/);
  const e410 = await refused(410);
  assert.match(e410.message, /HTTP 410.*withdrawn/);
  assert.match(e410.message, /What was tried/);
  const e401 = await refused(401);
  assert.match(e401.message, /did not accept your sign-in \(HTTP 401\).*az login/);
  assert.match(e401.message, /What was tried/);
  const e403 = await refused(403);
  assert.match(e403.message, /not allowed to ask this agent \(HTTP 403\).*Read/);
  for (const error of [e404, e410, e401, e403]) assert.ok(!error.message.includes(CANARIES.error) && !error.message.includes(PBI_TOKEN) && !error.message.includes(HOST), 'neither what the service said, nor the token, nor the host');
});

test('any other refusal, a busy service or a dropped connection fails that question only, once: a question is never sent again by itself because it costs capacity', async () => {
  for (const status of [400, 429, 500, 503]) {
    const { route, calls } = service([[startsWith('POST', `${BASE}/responses`), () => json({ error: { code: 'whatever', message: CANARIES.error } }, status)]]);
    const result = await route.ask({ base: BASE, question: 'q', stage: 'draft' });
    assert.deepEqual(result, { ok: false, httpStatus: status, status: null, toolCalls: 0, models: [], reason: `The route answered HTTP ${status}.` });
    assert.equal(calls.length, 1);
  }
  const dropped = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  const { route, calls } = service([[startsWith('POST', `${BASE}/responses`), dropped]]);
  const result = await route.ask({ base: BASE, question: 'q', stage: 'draft' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /no answer \(ECONNRESET\)/);
  assert.equal(calls.length, 1);
});

test('what the service sends never comes out of the route: not the answer, the generated query, the model’s name, the instructions or the question, in any result', async () => {
  const items = [execute(1), call(2, 'trace.analyze_semantic_model', { natural_language_query: CANARIES.nlq })];
  const results = [];
  for (const respond of [() => sseResponse(stream(items)), () => json({ id: 'r', status: 'completed', output_text: CANARIES.answer, instructions: CANARIES.instructions, output: items })]) {
    results.push(await service([[startsWith('POST', `${BASE}/responses`), respond]]).route.ask({ base: BASE, question: CANARIES.question, stage: 'draft' }));
  }
  for (const text of [JSON.stringify(results), JSON.stringify(await service([[at('POST', definitionUrl), () => json(definition)]]).route.dataSources({ workspaceId: WS, agentId: AGENT, stage: 'draft' }))]) {
    for (const [name, canary] of Object.entries(CANARIES)) assert.ok(!text.includes(canary), `${name} came out`);
  }
});
