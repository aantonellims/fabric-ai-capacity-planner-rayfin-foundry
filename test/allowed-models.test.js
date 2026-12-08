import test from 'node:test';
import assert from 'node:assert/strict';
import { MCP_URL, resolveFabricItems } from '../scripts/lib/fabric-iq.mjs';
import { NOT_ON_A_CAPACITY, WHERE_THE_ID_IS, checkAllowedModels } from '../scripts/lib/allowed-models-check.mjs';

const G = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const [M1, M2, M3, WS1, WS2, CAP1] = [G(1), G(2), G(3), G(4), G(5), G(6)];

// A Fabric IQ server that answers what it is told to: `script` maps a JSON-RPC method (or the tool call of an id) to a response; the requests it got are kept.
function server(script = {}) {
  const seen = [];
  const request = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, headers: init.headers, body });
    const key = body.method === 'tools/call' ? `call:${body.params.arguments.fabricItemId}` : body.method;
    const answer = typeof script[key] === 'function' ? script[key](body) : script[key];
    if (answer instanceof Error) throw answer;
    const { status = 200, json, text, session } = answer ?? { json: { jsonrpc: '2.0', id: body.id, result: {} } };
    return { status, headers: { get: (name) => (name.toLowerCase() === 'mcp-session-id' ? (session ?? (body.method === 'initialize' ? 'session-1' : null)) : null) }, text: async () => text ?? JSON.stringify(json ?? {}) };
  };
  return { request, seen };
}
const item = (id, itemType = 'SemanticModel', workspaceId = WS1) => ({ json: { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify({ fabricItemId: id, itemType, workspaceId, instructions: 'x' }) }] } } });

test('the ids are looked up with the three calls the app makes, in one session, with the token as a bearer and nothing else in the request', async () => {
  const fake = server({ [`call:${M1}`]: item(M1), [`call:${M2}`]: item(M2, 'Report', WS2) });
  const results = await resolveFabricItems([M1, M2], { token: 'the-token', request: fake.request });
  assert.deepEqual(results.get(M1), { kind: 'found', itemType: 'SemanticModel', workspaceId: WS1 });
  assert.deepEqual(results.get(M2), { kind: 'found', itemType: 'Report', workspaceId: WS2 });
  assert.deepEqual(fake.seen.map((call) => call.body.method), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call']);
  assert.ok(fake.seen.every((call) => call.url === MCP_URL && call.headers.Authorization === 'Bearer the-token' && call.headers.Accept.includes('text/event-stream')));
  assert.equal(fake.seen[0].headers['Mcp-Session-Id'], undefined, 'the first call has no session');
  assert.ok(fake.seen.slice(1).every((call) => call.headers['Mcp-Session-Id'] === 'session-1'), 'the session of initialize is used for the rest');
  assert.deepEqual(fake.seen[2].body.params, { name: 'ResolveFabricItem', arguments: { fabricItemId: M1 } });
  assert.deepEqual(fake.seen[0].body.params.protocolVersion, '2025-03-26');
  assert.ok(!JSON.stringify(fake.seen.map((call) => call.body)).includes('the-token'), 'the token is in the header only');
});

test('an answer that is an event stream is read like a JSON one, and the workspace is kept in lower case', async () => {
  const stream = { text: `event: message\ndata: ${JSON.stringify(item(M1, 'SemanticModel', WS1.toUpperCase()).json)}\n\n` };
  const results = await resolveFabricItems([M1], { token: 't', request: server({ [`call:${M1}`]: stream }).request });
  assert.deepEqual(results.get(M1), { kind: 'found', itemType: 'SemanticModel', workspaceId: WS1 });
  const without = await resolveFabricItems([M1], { token: 't', request: server({ [`call:${M1}`]: { json: { result: { content: [{ type: 'text', text: '{"fabricItemId":"x","itemType":"SemanticModel"}' }] } } } }).request });
  assert.deepEqual(without.get(M1), { kind: 'found', itemType: 'SemanticModel' }, 'a workspace that Fabric IQ does not give is not made up');
});

test('an id that is nothing, or that this account cannot read, is "missing", and an error of another kind is not taken for it', async () => {
  const notFound = { json: { result: { isError: true, content: [{ type: 'text', text: '{"Answer":"The requested artifact could not be found, or you do not have access to it.","Status":"error","Error":{"Code":"ArtifactNotFound"}}' }] } } };
  const rpcError = { json: { jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'ArtifactNotFound: nothing has this id' } } };
  const broken = { json: { result: { isError: true, content: [{ type: 'text', text: 'Internal error while reading the model' }] } } };
  const garbage = { text: 'not json at all' };
  const noItem = { json: { result: { content: [{ type: 'text', text: 'plain words' }] } } };
  const results = await resolveFabricItems([M1, M2, M3, WS1, WS2], {
    token: 't', request: server({ [`call:${M1}`]: notFound, [`call:${M2}`]: rpcError, [`call:${M3}`]: broken, [`call:${WS1}`]: garbage, [`call:${WS2}`]: noItem }).request,
  });
  assert.deepEqual(results.get(M1), { kind: 'missing' });
  assert.deepEqual(results.get(M2), { kind: 'missing' });
  assert.deepEqual(results.get(M3), { kind: 'unavailable', detail: 'Internal error while reading the model' });
  assert.deepEqual(results.get(WS1), { kind: 'unavailable', detail: 'the answer could not be read' });
  assert.deepEqual(results.get(WS2), { kind: 'unavailable', detail: 'the answer could not be read' });
});

test('Fabric IQ turning the account away is told apart from an outage and from a network that drops, and none of them throws', async () => {
  const refused = await resolveFabricItems([M1, M2], { token: 't', request: server({ initialize: { status: 403, json: {} } }).request });
  assert.deepEqual([...refused.values()], [{ kind: 'refused', status: 403 }, { kind: 'refused', status: 403 }], 'every id gets the answer');
  const down = await resolveFabricItems([M1], { token: 't', request: server({ initialize: { status: 503, text: '' } }).request });
  assert.deepEqual(down.get(M1), { kind: 'unavailable', detail: 'HTTP 503' });
  const partly = await resolveFabricItems([M1, M2], { token: 't', request: server({ [`call:${M1}`]: item(M1), [`call:${M2}`]: { status: 429, text: '' } }).request });
  assert.equal(partly.get(M1).kind, 'found', 'what was answered is kept');
  assert.deepEqual(partly.get(M2), { kind: 'unavailable', detail: 'HTTP 429' });
  const noAuth = await resolveFabricItems([M1, M2], { token: 't', request: server({ [`call:${M1}`]: item(M1), [`call:${M2}`]: { status: 401, text: '' } }).request });
  assert.deepEqual(noAuth.get(M2), { kind: 'refused', status: 401 });
  const dropped = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  const lost = await resolveFabricItems([M1, M2], { token: 't', request: server({ initialize: dropped }).request });
  assert.deepEqual(lost.get(M1), { kind: 'unavailable', detail: 'ECONNRESET' });
  const slow = await resolveFabricItems([M1], { token: 't', request: server({ initialize: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }).request });
  assert.deepEqual(slow.get(M1), { kind: 'unavailable', detail: 'timed out' });
});

// ---------- the lines of the check ----------
const capacity = (state = 'Active', id = CAP1) => ({ id, displayName: 'Cap One', sku: 'F64', state, region: 'West Europe' });
const world = ({ workspaces = {}, items = {}, capacities = [capacity()] } = {}) => {
  const asked = [];
  return {
    asked,
    request: async (method, route) => {
      asked.push(route);
      const workspace = /^\/workspaces\/([^/]+)$/.exec(route);
      if (workspace) return workspaces[workspace[1]] ?? { status: 404, json: {} };
      const found = /^\/workspaces\/[^/]+\/items\/([^/]+)$/.exec(route);
      if (found) return items[found[1]] ?? { status: 403, json: {} };
      return { status: 404, json: {} };
    },
    capacities: async () => capacities,
  };
};
const found = (id, itemType = 'SemanticModel', workspaceId = WS1) => [id, { kind: 'found', itemType, workspaceId }];
const checkOf = (ids, answers, deps, progress) => checkAllowedModels(ids, { resolveItems: async () => new Map(answers), progress, ...deps });
const inWs1 = { [WS1]: { status: 200, json: { displayName: 'Sales', capacityId: CAP1 } } };

test('one line for each model: its name, its workspace, and the name and state of its capacity', async () => {
  const fake = world({ workspaces: inWs1, items: { [M1]: { status: 200, json: { displayName: 'Sales model' } }, [M2]: { status: 200, json: { displayName: 'Stock model' } } } });
  const checks = await checkOf([M1, M2], [found(M1), found(M2)], fake);
  assert.deepEqual(checks.map((entry) => [entry.id, entry.status]), [['allowed-model-1', 'ok'], ['allowed-model-2', 'ok']]);
  assert.equal(checks[0].detail, `"Sales model" (${M1}) in the workspace "Sales", on the capacity Cap One (F64, Active)`);
  assert.equal(checks[1].detail, `"Stock model" (${M2}) in the workspace "Sales", on the capacity Cap One (F64, Active)`);
  assert.deepEqual(checks[0].capacity, { id: CAP1, name: 'Cap One', region: 'West Europe' }, 'the capacity is kept for the checks of FUAM\'s data and of the accelerator\'s region');
  assert.equal(fake.asked.filter((route) => route === `/workspaces/${WS1}`).length, 1, 'a workspace is read once, however many models it holds');
  assert.ok(checks.every((entry) => entry.label === 'Allowed model'));
});

test('an id that cannot be read is refused with what to do about it: not found or no access, not a model, no capacity', async () => {
  const fake = world({ workspaces: { ...inWs1, [WS2]: { status: 200, json: { displayName: 'Shared things' } } } });
  const checks = await checkOf([M1, M2, M3], [[M1, { kind: 'missing' }], found(M2, 'Report'), found(M3, 'SemanticModel', WS2)], fake);
  assert.deepEqual(checks.map((entry) => entry.status), ['fail', 'fail', 'fail']);
  assert.equal(checks[0].detail, `${M1} was not found, or this account cannot read it`);
  assert.ok(checks[0].fix.includes(WHERE_THE_ID_IS) && /ask its owner for access/.test(checks[0].fix));
  assert.equal(checks[1].detail, `${M2} is a report, not a semantic model`);
  assert.match(checks[1].fix, /Use the id of the semantic model itself/);
  assert.match(checks[2].detail, /is in the workspace "Shared things", which is not on a Fabric capacity/);
  assert.equal(checks[2].fix, NOT_ON_A_CAPACITY);
  assert.match(NOT_ON_A_CAPACITY, /sizes Fabric capacities only/);
});

test('what cannot be told is a warning, not a refusal: a paused capacity, a capacity this account cannot list, a workspace it cannot read, an outage', async () => {
  const paused = await checkOf([M1], [found(M1)], world({ workspaces: inWs1, capacities: [capacity('Paused')] }));
  assert.equal(paused[0].status, 'warn');
  assert.match(paused[0].detail, /on the capacity Cap One \(F64, Paused\)/);
  assert.match(paused[0].fix, /paused cannot run queries/);
  assert.equal(paused[0].capacity.id, CAP1);

  const unlisted = await checkOf([M1], [found(M1)], world({ workspaces: inWs1, capacities: [] }));
  assert.equal(unlisted[0].status, 'warn');
  assert.match(unlisted[0].detail, new RegExp(`on the capacity ${CAP1} \\(its name and state are not readable with this account\\)`));
  assert.deepEqual(unlisted[0].capacity, { id: CAP1 });

  const noWorkspace = await checkOf([M1], [found(M1)], world());
  assert.equal(noWorkspace[0].status, 'warn');
  assert.match(noWorkspace[0].detail, /its workspace cannot be read with this account, so its capacity is not known/);
  assert.equal(noWorkspace[0].capacity, undefined);

  const noWorkspaceId = await checkOf([M1], [[M1, { kind: 'found', itemType: 'SemanticModel' }]], world());
  assert.equal(noWorkspaceId[0].status, 'warn');
  assert.match(noWorkspaceId[0].detail, /does not say which workspace it is in/);

  const outage = await checkOf([M1], [[M1, { kind: 'unavailable', detail: 'HTTP 503' }]], world());
  assert.equal(outage[0].status, 'warn');
  assert.match(outage[0].detail, /could not be looked up now \(HTTP 503\)/);

  const refused = await checkOf([M1], [[M1, { kind: 'refused', status: 403 }]], world());
  assert.equal(refused[0].status, 'fail', 'Fabric IQ itself turning the account away means the app cannot work for it either');
  assert.match(refused[0].detail, /Fabric IQ turned this account away \(HTTP 403\)/);
  assert.match(refused[0].fix, /the person who deploys/);
});

test('a model whose name cannot be read is still shown by its id, a model that was not answered for is an outage, and progress is said for each', async () => {
  const unnamed = await checkOf([M1], [found(M1)], world({ workspaces: inWs1 }));
  assert.equal(unnamed[0].detail, `${M1} in the workspace "Sales", on the capacity Cap One (F64, Active)`);
  const silent = await checkOf([M1], [], world());
  assert.equal(silent[0].status, 'warn');
  const lines = [];
  await checkOf([M1, M2], [found(M1), found(M2)], world({ workspaces: inWs1 }), (line) => lines.push(line));
  assert.deepEqual(lines, ['  looking up 2 semantic models with Fabric IQ ...', `  checking the allowed model ${M1} ...`, `  checking the allowed model ${M2} ...`]);
  const failing = await checkAllowedModels([M1], { resolveItems: async () => new Map([found(M1)]), request: async () => { throw new Error('no network'); }, capacities: async () => { throw new Error('no network'); } });
  assert.equal(failing[0].status, 'warn', 'a Fabric API that does not answer does not make an id wrong');
});
