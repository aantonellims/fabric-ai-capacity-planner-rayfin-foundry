import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { APP_LOGIN, APP_SCOPE, REQUIRED_SECRETS, TOKEN_REFUSED, agentProblems, allowListVerdict, appCallProblems, appToken, callApp, formatSmoke, hostingVerdict, keychainProblem, loadRayfinAuth, networkCause, runSmoke, secretNames, versionVerdict } from '../scripts/smoke.mjs';

const agent = JSON.parse(readFileSync(fileURLToPath(new URL('../agent/agent.json', import.meta.url)), 'utf8'));
const WS = 'aaaaaaaa-1111-4111-8111-111111111111';
const ITEM = 'bbbbbbbb-2222-4222-8222-222222222222';
const CAP = 'cccccccc-3333-4333-8333-333333333333';
const SUB = 'dddddddd-4444-4444-8444-444444444444';
const ENDPOINT = 'https://aif-x.services.ai.azure.com/api/projects/x-project';
const quiet = () => {};

const published = (change = (definition) => definition) => ({
  versions: { latest: { version: '7', definition: change({ kind: 'prompt', model: 'gpt-5.5', harness: { type: 'microsoft_copilot_preview' }, skills: agent.skills.map((name) => ({ name, version: '1' })), tools: structuredClone(agent.tools) }) } },
});

test('the secrets of the app are read from whatever shape the Rayfin CLI lists them in, and only names are kept', () => {
  assert.deepEqual(secretNames(JSON.stringify([{ name: 'A_ONE', updatedAt: 'x' }, 'B_TWO'])), ['A_ONE', 'B_TWO']);
  assert.deepEqual(secretNames(`Some banner\n${JSON.stringify({ secrets: [{ name: 'C_THREE' }] })}`), ['C_THREE']);
  assert.deepEqual(secretNames(JSON.stringify({ items: ['D_FOUR'] })), ['D_FOUR']);
  assert.deepEqual(secretNames(JSON.stringify({ data: [{ name: 'E_FIVE' }, { nothing: 1 }] })), ['E_FIVE']);
  assert.deepEqual(secretNames('{ broken "name": "F_SIX", "value": "x" }'), ['F_SIX']);
  assert.deepEqual(secretNames(''), []);
  assert.deepEqual(secretNames('no json here'), []);
  assert.deepEqual(REQUIRED_SECRETS, ['FOUNDRY_PROJECT_ENDPOINT', 'FOUNDRY_AGENT_NAME', 'ALLOWED_MODEL_IDS'], 'every deployment sets the models the app may read: without them the app refuses every model');
  assert.equal(APP_LOGIN, 'npx rayfin login');
  assert.match(APP_SCOPE, /Item\.Execute\.All$/);
});

test('the agent in the project is compared with the repository: harness, Skills and the function tools the app answers', () => {
  assert.deepEqual(agentProblems(published(), agent), []);
  assert.deepEqual(agentProblems({}, agent), ['the project has no version of the agent']);
  assert.deepEqual(agentProblems(published((definition) => ({ ...definition, harness: { type: 'other' } })), agent), ['it does not run on the Microsoft Copilot harness']);
  assert.match(agentProblems(published((definition) => ({ ...definition, skills: definition.skills.slice(1) })), agent).join(), /its Skills are .*, not fabric-ai-cu-forecast, fabric-capacity-insights, semantic-model-complexity/);
  assert.match(agentProblems(published((definition) => ({ ...definition, skills: undefined })), agent).join(), /its Skills are none/);
  assert.match(agentProblems(published((definition) => ({ ...definition, tools: definition.tools.filter((tool) => tool.name !== 'run_forecast') })), agent).join(), /function tools are not the ones the app answers.*deploy-agents/);
});

test('a web site that does not answer is a warning for 15 minutes after the deployment, and a failure after that', () => {
  const now = Date.parse('2027-01-01T12:00:00Z');
  const minutesAgo = (minutes) => new Date(now - minutes * 60_000).toISOString();
  assert.equal(hostingVerdict({ status: 200 }, minutesAgo(1), now).status, 'ok');
  assert.equal(hostingVerdict({ status: 302 }, minutesAgo(1), now).status, 'ok');
  assert.match(hostingVerdict({ status: 401 }, minutesAgo(60), now).detail, /asks for a sign-in/);
  assert.equal(hostingVerdict({ status: 404 }, minutesAgo(5), now).status, 'warn');
  assert.equal(hostingVerdict({ error: 'ENOTFOUND' }, minutesAgo(5), now).status, 'warn');
  const late = hostingVerdict({ status: 404 }, minutesAgo(30), now);
  assert.equal(late.status, 'fail');
  assert.match(late.fix, /paused/, 'a 404 from a Fabric app usually means a paused capacity');
  assert.equal(hostingVerdict({ status: 500 }, undefined, now).status, 'fail');
  assert.match(hostingVerdict({ error: 'ECONNRESET' }, minutesAgo(30), now).detail, /no answer \(ECONNRESET\)/);
});

test('the answers of the two functions of the app say what is wrong, with the cause of an advisor that failed', () => {
  assert.deepEqual(appCallProblems({ status: { configured: false }, advisor: { status: 'completed' } }), []);
  assert.match(appCallProblems({ status: undefined, advisor: { status: 'completed' } }).join(), /capacityEventsStatus did not answer/);
  assert.match(appCallProblems({ status: {}, advisor: undefined }).join(), /capacityEventsStatus did not answer.*agentTurn did not answer/);
  const failed = (errorCode, errorMessage) => appCallProblems({ status: { configured: true }, advisor: { status: 'failed', errorCode, errorMessage } }).join();
  assert.match(failed('not_configured'), /not_configured.*FOUNDRY_PROJECT_ENDPOINT has not reached the functions/);
  assert.match(failed('forbidden'), /forbidden.*no Azure AI User role/);
  assert.match(failed('unauthorized'), /unauthorized.*rejected the sign-in/);
  assert.match(failed('not_found'), /not_found.*deploy-agents/);
  assert.match(failed('odd', 'the model said no'), /odd: the model said no/);
  assert.match(failed(undefined, undefined), /error: the advisor failed/);
});

// ---------- the whole check, with every call replaced ----------
const stateOf = (change = (state) => state) => change({
  azure: { subscription: SUB, tenantId: 'tenant', resourceGroupName: 'rg-x', accountName: 'aif-x', modelDeploymentName: 'gpt-5.5', accountResourceId: '/subscriptions/x/accounts/aif-x', projectEndpoint: ENDPOINT },
  rayfin: { workspaceId: WS, itemId: ITEM, itemName: 'ai-capacity-planner', hostingUrl: 'https://app.example/site', deployedAt: new Date(Date.now() - 3_600_000).toISOString(), foundryEndpoint: ENDPOINT, apiUrl: 'https://api.example/', publishableKey: 'pk' },
});
const azRun = (overrides = {}) => (args) => {
  const line = args.join(' ');
  for (const [pattern, answer] of Object.entries(overrides)) if (new RegExp(pattern).test(line)) return answer;
  if (line.startsWith('group show')) return { status: 0, stdout: '{}' };
  if (line.startsWith('cognitiveservices account show')) return { status: 0, stdout: JSON.stringify({ properties: { provisioningState: 'Succeeded' } }) };
  if (line.startsWith('cognitiveservices account deployment show')) return { status: 0, stdout: JSON.stringify({ properties: { provisioningState: 'Succeeded' }, sku: { capacity: 200 } }) };
  if (line.startsWith('ad signed-in-user show')) return { status: 0, stdout: 'object-id\n' };
  if (line.startsWith('role assignment list')) return { status: 0, stdout: '["object-id"]' };
  return { status: 1, stderr: `unexpected: ${line}` };
};
const fabricStub = ({ capacityState = 'Active', item = { status: 200, json: { displayName: 'ai-capacity-planner' } } } = {}) => async (method, route) => {
  if (route === `/workspaces/${WS}`) return { status: 200, json: { displayName: 'AI Capacity Planner', capacityId: CAP } };
  if (route === '/capacities') return { status: 200, json: { value: [{ id: CAP, displayName: 'Cap One', sku: 'F8', state: capacityState }] } };
  if (route === `/workspaces/${WS}/items/${ITEM}`) return item;
  return { status: 404, json: {} };
};
const fetchStub = ({ agentAnswer = { status: 200, json: async () => published() }, site = { status: 200 } } = {}) => async (url) => (String(url).startsWith(ENDPOINT) ? { text: async () => JSON.stringify(await agentAnswer.json()), ...agentAnswer } : site);
const secretsOutput = (names) => ({ status: 0, stdout: JSON.stringify({ secrets: names.map((name) => ({ name })) }) });
// What the deployed functions answer, by name; a test changes one of them.
const SOURCE = { version: '1.0.0', commit: 'abc1234', commitKnown: true, commitFromGit: false };
const answersOf = (changes = {}) => async (name) => {
  const table = {
    capacityEventsStatus: { configured: false }, buildInfo: { version: '1.0.0', commit: 'abc1234' }, allowedModels: { mode: 'list', ids: [WS, ITEM] },
    agentTurn: { status: 'completed', inputTokens: 12 }, ...changes,
  };
  const answer = typeof table[name] === 'function' ? table[name]() : table[name];
  if (answer instanceof Error) throw answer;
  return answer;
};
function depsFor(overrides = {}) {
  const slept = [];
  const deps = {
    state: stateOf(), az: azRun(), fabric: fabricStub(), fetch: fetchStub(), token: () => 'tok', sleep: async (ms) => { slept.push(ms); }, agentAnswers: async () => ({ ok: true, seconds: 4.6 }),
    cli: () => 'rayfin.js', exec: () => secretsOutput([...REQUIRED_SECRETS, 'OTHER']), env: {}, appToken: async () => 'app-token', source: () => SOURCE, keychainProblem: () => undefined,
    caller: answersOf(), ...overrides,
  };
  return { deps, slept };
}
const idsOf = (result) => Object.fromEntries(result.checks.map((entry) => [entry.id, entry.status]));

test('a healthy deployment passes every check, including the call of the deployed app', async () => {
  const { deps } = depsFor();
  const result = await runSmoke({ environment: 'cuplanner' }, deps);
  assert.equal(result.ok, true);
  assert.deepEqual(idsOf(result), { state: 'ok', azure: 'ok', role: 'ok', agent: 'ok', 'agent-answers': 'ok', fabric: 'ok', hosting: 'ok', secrets: 'ok', app: 'ok', version: 'ok', 'allowed-models': 'ok' });
  assert.match(result.checks.find((entry) => entry.id === 'version').detail, /the deployed app is v1\.0\.0 \(abc1234\), the same as this source/);
  assert.match(result.checks.find((entry) => entry.id === 'allowed-models').detail, /may read 2 semantic models/);
  assert.match(result.checks.find((entry) => entry.id === 'agent-answers').detail, /was answered in 5 s/);
  assert.match(result.checks.find((entry) => entry.id === 'app').detail, /advisor answered \(12 input tokens\).*not connected \(optional\)/);
  assert.match(result.checks.find((entry) => entry.id === 'agent').detail, /cu-planner-advisor version 7 on gpt-5\.5, 3 Skills/);
  assert.match(formatSmoke(result.checks), /No problem found\./);
});

test('the version of the deployed app is compared with this source: the same one passes, another one fails and names both, and an app that cannot say is a warning', () => {
  assert.equal(versionVerdict(SOURCE, { version: '1.0.0', commit: 'abc1234def' }).status, 'ok', 'an abbreviation of another length is the same commit');
  assert.equal(versionVerdict(SOURCE, { version: 'v1.0.0', commit: 'ABC1234' }).status, 'ok');
  const otherVersion = versionVerdict(SOURCE, { version: '0.9.0', commit: 'abc1234' });
  assert.equal(otherVersion.status, 'fail');
  assert.match(otherVersion.detail, /the deployed app is v0\.9\.0 \(abc1234\), but this source is v1\.0\.0 \(abc1234\)/);
  assert.match(otherVersion.fix, /node scripts\/deploy-rayfin\.mjs/);
  const otherCommit = versionVerdict(SOURCE, { version: '1.0.0', commit: 'fedcba9' });
  assert.equal(otherCommit.status, 'fail', 'the same version from another commit is another build');
  assert.match(otherCommit.detail, /v1\.0\.0 \(fedcba9\), but this source is v1\.0\.0 \(abc1234\)/);
  const noCommit = versionVerdict({ ...SOURCE, commit: '', commitKnown: false }, { version: '1.0.0', commit: 'fedcba9' });
  assert.equal(noCommit.status, 'ok', 'a source whose commit nothing tells is compared by version only');
  assert.match(noCommit.detail, /commit could not be compared/);
  for (const answer of [undefined, null, {}, { version: '' }, { version: 7 }, { error: 'HTTP 404 FunctionNotFound' }]) {
    const verdict = versionVerdict(SOURCE, answer);
    assert.equal(verdict.status, 'warn', JSON.stringify(answer));
    assert.match(verdict.fix, /deploy this version again/);
  }
});

test('what the app says about the models it may read is told plainly, and an app with no usable list is a warning with what to do', () => {
  assert.equal(allowListVerdict({ mode: 'list', ids: [WS, ITEM] }).status, 'ok');
  assert.match(allowListVerdict({ mode: 'list', ids: [WS, ITEM] }).detail, /may read 2 semantic models$/);
  assert.match(allowListVerdict({ mode: 'list', ids: [WS] }).detail, /may read 1 semantic model$/);
  assert.match(allowListVerdict({ mode: 'all' }).detail, /every semantic model.*--allow-all-models/);
  const none = allowListVerdict({ mode: 'not-configured' });
  assert.equal(none.status, 'warn');
  assert.match(none.detail, /refuses every model/);
  assert.match(none.fix, /--allowed-models <ids> or --allow-all-models/);
  assert.equal(allowListVerdict(undefined), undefined, 'a function that is not there says nothing');
  assert.equal(allowListVerdict({ mode: 'something else' }), undefined);
});

test('a deployed app of another version than this source fails the check, and one that cannot say its version or its models is a warning or says nothing', async () => {
  const other = await runSmoke({ environment: 'cuplanner' }, depsFor({ caller: answersOf({ buildInfo: { version: '0.9.0', commit: 'abc1234' } }) }).deps);
  assert.equal(idsOf(other).version, 'fail');
  assert.equal(other.ok, false);
  assert.match(formatSmoke(other.checks), /v0\.9\.0.*v1\.0\.0/s);
  const older = await runSmoke({ environment: 'cuplanner' }, depsFor({ caller: answersOf({ buildInfo: new Error('HTTP 404 FunctionNotFound'), allowedModels: new Error('HTTP 404 FunctionNotFound') }) }).deps);
  assert.equal(idsOf(older).version, 'warn');
  assert.equal('allowed-models' in idsOf(older), false, 'a function that is not there says nothing about the models');
  assert.equal(older.ok, true, 'a warning does not fail the check');
  const unreadable = await runSmoke({ environment: 'cuplanner' }, depsFor({ source: () => { throw new Error('The root package.json has no version'); } }).deps);
  assert.equal(idsOf(unreadable).version, 'warn');
  assert.match(unreadable.checks.find((entry) => entry.id === 'version').detail, /could not be read/);
});

test('the advisor is asked the way the function takes its argument: one parameter named request (the deployed function answers MissingInput otherwise)', async () => {
  const calls = [];
  const { deps } = depsFor({ caller: async (name, body) => { calls.push({ name, body }); return name === 'capacityEventsStatus' ? { configured: false } : { status: 'completed', inputTokens: 3 }; } });
  assert.equal((await runSmoke({ environment: 'cuplanner' }, deps)).ok, true);
  const turn = calls.find((call) => call.name === 'agentTurn');
  assert.deepEqual(Object.keys(turn.body), ['request']);
  assert.equal(turn.body.request.items.length, 1);
  assert.equal(turn.body.request.items[0].kind, 'message');
  assert.deepEqual(calls.find((call) => call.name === 'capacityEventsStatus').body, {});
});

test('a call of the deployed app exchanges the token, posts the body as given, and says what a refused function answered', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: init.body });
    if (String(url).endsWith('/api/auth/v1/brokered/token')) return { ok: true, status: 200, json: async () => ({ accessToken: 'session' }) };
    if (String(url).includes('/functions/agentTurn/')) return { ok: false, status: 400, json: async () => ({ status: 'BadRequest', errors: [{ errorCode: 'MissingInput', message: 'Parameter not found in the request' }] }) };
    return { ok: true, status: 200, json: async () => ({ output: { configured: false } }) };
  };
  try {
    const rayfin = { apiUrl: 'https://app.example/', publishableKey: 'key', itemId: ITEM };
    assert.deepEqual(await callApp(rayfin, 'entra', 'capacityEventsStatus', {}), { configured: false });
    await assert.rejects(callApp(rayfin, 'entra', 'agentTurn', { items: [] }), /the function agentTurn answered HTTP 400 \(MissingInput: Parameter not found in the request\)/);
    assert.equal(seen[1].url, 'https://app.example/functions/capacityEventsStatus/invoke');
    assert.equal(seen[1].body, '{}');

    // A token the app does not accept is told apart from an app that fails.
    globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
    await assert.rejects(callApp(rayfin, 'entra', 'agentTurn', {}), (error) => error.code === TOKEN_REFUSED && error.status === 401);
    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await assert.rejects(callApp(rayfin, 'entra', 'agentTurn', {}), (error) => error.code === undefined && /HTTP 503/.test(error.message));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a model the harness refuses is a failure with what to do, and an agent that cannot be asked yet is only a warning', async () => {
  const refused = await runSmoke({ environment: 'cuplanner' }, depsFor({ agentAnswers: async () => ({ ok: false, kind: 'model', detail: "400 Unsupported parameter: 'reasoning.effort' is not supported with this model." }) }).deps);
  const entry = refused.checks.find((item) => item.id === 'agent-answers');
  assert.equal(entry.status, 'fail');
  assert.match(entry.detail, /reasoning\.effort/);
  assert.match(entry.fix, /gpt-6\.2-sol and gpt-6\.2-astra were refused.*--model gpt-6\.1-terra/);
  assert.equal(refused.ok, false);
  const early = await runSmoke({ environment: 'cuplanner' }, depsFor({ agentAnswers: async () => ({ ok: false, kind: 'refused', detail: 'HTTP 403' }) }).deps);
  assert.equal(early.checks.find((item) => item.id === 'agent-answers').status, 'warn');
  assert.equal(early.ok, true, 'a warning does not stop the run');
  const stale = await runSmoke({ environment: 'cuplanner' }, depsFor({ agentAnswers: async () => { throw new Error('a stale agent must not be asked'); }, fetch: fetchStub({ agentAnswer: { status: 404, json: async () => ({}) } }) }).deps);
  assert.equal(stale.checks.some((item) => item.id === 'agent-answers'), false, 'an agent that is not there is not asked');
});

test('without a recorded deployment there is nothing to check, and the check says which scripts to run', async () => {
  const result = await runSmoke({ environment: 'team' }, { state: {} });
  assert.equal(result.ok, false);
  assert.match(result.checks[0].fix, /provision\.mjs and node scripts\/deploy-rayfin\.mjs first --environment team/);
});

test('what is wrong is reported check by check: a stale agent, a paused capacity, a missing secret, a role that is not there', async () => {
  const stale = depsFor({ fetch: fetchStub({ agentAnswer: { status: 200, json: async () => published((definition) => ({ ...definition, skills: [] })) } }) });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner' }, stale.deps)).agent, 'fail');
  const missing = depsFor({ fetch: fetchStub({ agentAnswer: { status: 404, json: async () => ({}) } }) });
  assert.match((await runSmoke({ environment: 'cuplanner' }, missing.deps)).checks.find((entry) => entry.id === 'agent').detail, /no agent called cu-planner-advisor/);
  const forbidden = depsFor({ fetch: fetchStub({ agentAnswer: { status: 403, json: async () => ({}) } }) });
  assert.match((await runSmoke({ environment: 'cuplanner' }, forbidden.deps)).checks.find((entry) => entry.id === 'agent').fix, /Azure AI User role/);

  const paused = depsFor({ fabric: fabricStub({ capacityState: 'Inactive' }) });
  const stopped = await runSmoke({ environment: 'cuplanner' }, paused.deps);
  assert.match(stopped.checks.find((entry) => entry.id === 'fabric').detail, /Cap One, which is Inactive/);
  assert.equal(stopped.ok, false);

  const noSecret = depsFor({ exec: () => secretsOutput(['FOUNDRY_AGENT_NAME']) });
  assert.match((await runSmoke({ environment: 'cuplanner' }, noSecret.deps)).checks.find((entry) => entry.id === 'secrets').detail, /no FOUNDRY_PROJECT_ENDPOINT/);
  const unlisted = depsFor({ exec: () => ({ status: 1, stdout: '{"status":"error"}', stderr: 'CapacityNotActive' }) });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner' }, unlisted.deps)).secrets, 'warn', 'a list that cannot be read is a warning, not a failure');

  const noRole = depsFor({ az: azRun({ '^role assignment list': { status: 0, stdout: '[]' } }) });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner' }, noRole.deps)).role, 'fail');
  const noGroup = depsFor({ az: azRun({ '^group show': { status: 1, stderr: 'ResourceGroupNotFound' } }) });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner' }, noGroup.deps)).azure, 'fail');
  const provisioning = depsFor({ az: azRun({ '^cognitiveservices account show': { status: 0, stdout: JSON.stringify({ properties: { provisioningState: 'Creating' } }) } }) });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner' }, provisioning.deps)).azure, 'fail');
  const noItem = depsFor({ fabric: fabricStub({ item: { status: 404, json: {} } }) });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner' }, noItem.deps)).fabric, 'fail');
});

// D-030: a Foundry project whose name was used before answers on and off as the earlier project did (404 "Project not found", 404 "Subdomain does not map to a resource.", 409 "The project
// workspace identity changed ..."), also after a success. Both Foundry calls of the check wait for it, for six minutes in all, and then say what to do.
const staleProject = { status: 404, json: async () => ({ error: { code: 'NotFound', message: 'Project not found' } }) };
const inTurn = (...answers) => {
  const rest = [...answers];
  return async (url) => {
    if (!String(url).startsWith(ENDPOINT)) return { status: 200 };
    const answer = rest.length > 1 ? rest.shift() : rest[0];
    return { text: async () => JSON.stringify(await answer.json()), ...answer };
  };
};

test('an agent read that the Foundry service answers as it does for a project of the same name deleted earlier is waited for, six minutes in all, and then reported as that, not as a missing agent (D-030)', async () => {
  const said = [];
  const { deps, slept } = depsFor({ fetch: inTurn(staleProject), say: (line) => said.push(line), agentAnswers: async () => { throw new Error('an agent that cannot be read is not asked'); } });
  const result = await runSmoke({ environment: 'cuplanner' }, deps);
  const entry = result.checks.find((item) => item.id === 'agent');
  assert.equal(entry.status, 'fail');
  assert.match(entry.detail, /^The Microsoft Foundry service still holds data of an earlier project with this name \(environment "cuplanner", account aif-x, project .+\)/);
  assert.match(entry.detail, /Use another --environment name \(for example cuplanner2\).*Nothing was deleted\./);
  assert.doesNotMatch(entry.detail, /no agent called/);
  assert.deepEqual(slept, Array(18).fill(20_000), 'eighteen waits of twenty seconds are six minutes');
  assert.equal(said.length, 18);
  assert.equal(result.checks.some((item) => item.id === 'agent-answers'), false, 'an agent that cannot be read is not asked');
});

test('the endpoint flaps, so the agent read waits for each such answer and goes on with the first real one, and the answers check gets what is left of the same six minutes (D-030)', async () => {
  let seen;
  const { deps, slept } = depsFor({
    fetch: inTurn(staleProject, { status: 409, json: async () => ({ error: { code: 'conflict', message: 'The project workspace identity changed during version creation. Read the current agent and retry.' } }) }, { status: 200, json: async () => published() }),
    say: () => {}, agentAnswers: async (options) => { seen = options.budget.leftMs; return { ok: true, seconds: 3 }; },
  });
  const result = await runSmoke({ environment: 'cuplanner' }, deps);
  assert.equal(idsOf(result)['agent'], 'ok');
  assert.deepEqual(slept, [20_000, 20_000]);
  assert.equal(seen, 6 * 60_000 - 40_000);
});

test('every other 404 of the agent read is still an answer at once, whatever words are around it (D-030)', async () => {
  for (const message of ['Agent not found', 'The agent cu-planner-advisor does not exist in this project', 'Skill not found']) {
    const { deps, slept } = depsFor({ fetch: inTurn({ status: 404, json: async () => ({ error: { code: 'NotFound', message } }) }) });
    const entry = (await runSmoke({ environment: 'cuplanner' }, deps)).checks.find((item) => item.id === 'agent');
    assert.match(entry.detail, /no agent called cu-planner-advisor/, message);
    assert.deepEqual(slept, [], message);
  }
});

test('an advisor that cannot be asked because the project holds an earlier one is a failure with the same message, not a warning that says to run it again (D-030)', async () => {
  const { deps } = depsFor({ agentAnswers: async () => ({ ok: false, kind: 'stale', detail: 'HTTP 409 (The project workspace identity changed during version creation. Read the current agent and retry.)' }) });
  const result = await runSmoke({ environment: 'cuplanner' }, deps);
  const entry = result.checks.find((item) => item.id === 'agent-answers');
  assert.equal(entry.status, 'fail');
  assert.match(entry.detail, /still holds data of an earlier project with this name \(environment "cuplanner", account aif-x.*another --environment name/);
  assert.match(entry.detail, /The last answer of the service: HTTP 409 \(The project workspace identity changed/);
  assert.equal(result.ok, false);
});

test('a new address that does not answer yet is a warning and an old one a failure, and only a server error or no answer is asked again', async () => {
  const young = () => depsFor({ state: stateOf((state) => { state.rayfin.deployedAt = new Date().toISOString(); return state; }) });
  const sleepsOf = async (site, build = young) => {
    const { deps } = build();
    const slept = [];
    const result = await runSmoke({ environment: 'cuplanner' }, { ...deps, fetch: fetchStub({ site }), sleep: async (ms) => { slept.push(ms); } });
    return { result, slept };
  };
  const noAnswer = await sleepsOf({ status: 503 });
  assert.equal(idsOf(noAnswer.result).hosting, 'warn');
  assert.equal(noAnswer.result.ok, true, 'a warning does not fail the check');
  assert.equal(noAnswer.slept.length, 3, 'a server error is asked three times');
  const missing = await sleepsOf({ status: 404 });
  assert.equal(idsOf(missing.result).hosting, 'warn');
  assert.equal(missing.slept.length, 0, 'an answer that is not a server error is not asked again');
  const old = await sleepsOf({ status: 404 }, () => depsFor());
  assert.equal(idsOf(old.result).hosting, 'fail');
});

test('the advisor is asked again while a new role or secret reaches the function, and then the cause is reported', async () => {
  const { deps, slept } = depsFor({ caller: async (name) => (name === 'capacityEventsStatus' ? { configured: true, database: 'Capacity Utilization' } : { status: 'failed', errorCode: 'forbidden' }) });
  const result = await runSmoke({ environment: 'cuplanner' }, deps);
  const app = result.checks.find((entry) => entry.id === 'app');
  assert.equal(app.status, 'fail');
  assert.match(app.detail, /advisor answered forbidden.*Azure AI User role/);
  assert.equal(slept.filter((ms) => ms === 45_000).length, 8, 'eight rounds, 45 seconds apart');

  let answers = 0;
  const recovering = depsFor({ caller: async (name) => (name === 'capacityEventsStatus' ? { configured: true, database: 'Capacity Utilization' } : (answers += 1) < 3 ? { status: 'failed', errorCode: 'not_configured' } : { status: 'completed', inputTokens: 5 }) });
  const recovered = await runSmoke({ environment: 'cuplanner' }, recovering.deps);
  assert.equal(idsOf(recovered).app, 'ok');
  assert.match(recovered.checks.find((entry) => entry.id === 'app').detail, /Capacity Events database Capacity Utilization is connected/);

  const other = depsFor({ caller: async (name) => (name === 'capacityEventsStatus' ? { configured: false } : { status: 'failed', errorCode: 'not_found' }) });
  await runSmoke({ environment: 'cuplanner' }, other.deps);
  assert.equal(other.slept.filter((ms) => ms === 45_000).length, 0, 'an error that waiting cannot cure is reported at once');
});

test('the first read of the agent is asked again when the network drops it, and a lasting failure is reported with its cause instead of a bare "fetch failed"', async () => {
  const dropped = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  let reads = 0;
  const flaky = async (url) => {
    if (!String(url).startsWith(ENDPOINT)) return { status: 200 };
    reads += 1;
    if (reads < 3) throw dropped('ECONNRESET');
    return { status: 200, text: async () => JSON.stringify(published()) };
  };
  const recovering = depsFor({ fetch: flaky });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner' }, recovering.deps)).agent, 'ok');
  assert.equal(reads, 3, 'dropped twice, answered the third time');
  assert.deepEqual(recovering.slept, [3000, 3000], 'asked again after 3 seconds each time');

  let calls = 0;
  const down = depsFor({ fetch: async (url) => { if (String(url).startsWith(ENDPOINT)) { calls += 1; throw dropped('ENOTFOUND'); } return { status: 200 }; } });
  const result = await runSmoke({ environment: 'cuplanner' }, down.deps);
  const advisorCheck = result.checks.find((entry) => entry.id === 'agent');
  assert.equal(advisorCheck.status, 'fail');
  assert.equal(advisorCheck.detail, 'the Foundry project did not answer (ENOTFOUND)');
  assert.equal(calls, 3, 'asked three times, no more');
  assert.equal(result.checks.some((entry) => entry.id === 'agent-answers'), false, 'an agent that could not be read is not asked a question');

  const refused = depsFor({ fetch: fetchStub({ agentAnswer: { status: 403, json: async () => ({}) } }) });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner' }, refused.deps)).agent, 'fail');
  assert.deepEqual(refused.slept, [], 'an answer, even a refusal, is not asked again');

  assert.equal(networkCause(dropped('ETIMEDOUT')), 'ETIMEDOUT');
  assert.equal(networkCause(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), 'timed out');
  assert.equal(networkCause(new Error('boom')), 'boom');
  assert.equal(networkCause(undefined), 'network error');
});

test('the sign-in module of the pinned Rayfin CLI is found (a path that does not exist made the app check a warning on every deployment), and an older path is tried second', async () => {
  const real = await loadRayfinAuth();
  assert.equal(typeof real.ensureAuthenticated, 'function');
  assert.equal(typeof real.isAuthenticated, 'function');

  const asked = [];
  const older = await loadRayfinAuth(async (specifier) => {
    asked.push(specifier);
    if (specifier.endsWith('/_internal/auth')) throw Object.assign(new Error('not exported'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    return { ensureAuthenticated: 'older' };
  });
  assert.deepEqual(asked, ['@microsoft/rayfin-cli/_internal/auth', '@microsoft/rayfin-cli/auth']);
  assert.equal(older.ensureAuthenticated, 'older');
  await assert.rejects(loadRayfinAuth(async () => { throw new Error('nothing here'); }), /nothing here/);
});

test('without keytar the sign-in cache of the Rayfin CLI is not asked for a token, and the warning says what to do instead of sending the person to a sign-in that cannot work here', async () => {
  const loaded = [];
  const cliAuth = async () => { loaded.push('the sign-in module of the Rayfin CLI'); return { ensureAuthenticated: async () => ({ token: 'cli-token' }) }; };
  const refused = () => ({ status: 1, stdout: '', stderr: 'AADSTS65002' });
  assert.equal(await appToken({ azure: { tenantId: 'tenant' } }, { run: refused, problem: () => 'Error: Cannot find module keytar', load: cliAuth }), undefined);
  assert.deepEqual(loaded, [], 'the CLI would only refuse, or discard a cache that it cannot read');
  assert.equal(await appToken({ azure: { tenantId: 'tenant' } }, { run: refused, problem: () => undefined, load: cliAuth }), 'cli-token');
  assert.equal(await appToken({}, { run: () => ({ status: 0, stdout: 'az-token\n' }), problem: () => { throw new Error('not looked at: the Azure CLI had a token'); }, load: cliAuth }), 'az-token');
  assert.equal(keychainProblem(() => 'no binary', {}), 'no binary');
  assert.equal(keychainProblem(() => 'no binary', { RAYFIN_ENCRYPTION_FALLBACK_ENABLED: 'true' }), undefined, 'plain-text token storage, when it was turned on, needs no keytar');

  const result = await runSmoke({ environment: 'cuplanner' }, depsFor({ appToken: async () => undefined, keychainProblem: () => 'Error: Cannot find module keytar' }).deps);
  const warned = result.checks.find((entry) => entry.id === 'app');
  assert.equal(warned.status, 'warn');
  assert.equal(result.ok, true);
  assert.match(warned.detail, /no token with the Item\.Execute\.All permission is available, and the Rayfin CLI cannot hold a sign-in in this project \(keytar does not load: Error: Cannot find module keytar\)$/);
  assert.match(warned.fix, /^Open the app in Fabric and send the Advisor one message instead; or run npm rebuild keytar --ignore-scripts=false in the project folder \(.*\), sign in once with npx rayfin login --tenant tenant, then: node scripts\/smoke\.mjs$/);
});

test('the app itself is only asked when it can be: --skip-app, a missing token or a missing connection leave that check out or make it a warning', async () => {
  const asked = depsFor({ caller: async () => { throw new Error('the app must not be called'); } });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner', skipApp: true }, asked.deps)).app, undefined);
  const noToken = depsFor({ appToken: async () => undefined });
  const warned = await runSmoke({ environment: 'cuplanner' }, noToken.deps);
  assert.equal(idsOf(warned).app, 'warn');
  assert.equal(warned.checks.find((entry) => entry.id === 'app').fix, 'Sign in once with npx rayfin login --tenant tenant, then: node scripts/smoke.mjs (a notebook session cannot open a browser: open the app in Fabric and send the Advisor one message instead)');
  const other = await runSmoke({ environment: 'cupnofuam' }, noToken.deps);
  assert.match(other.checks.find((entry) => entry.id === 'app').fix, /^Sign in once with npx rayfin login --tenant tenant, then: node scripts\/smoke\.mjs --environment cupnofuam \(/);

  // The sign-in of the Rayfin CLI may be another account or tenant: the app refuses it, which is a warning and not a failure of the deployment.
  const refused = depsFor({ caller: async () => { throw Object.assign(new Error('the token exchange of the app failed (HTTP 401)'), { code: TOKEN_REFUSED, status: 401 }); } });
  const refusedResult = await runSmoke({ environment: 'cuplanner' }, refused.deps);
  const refusal = refusedResult.checks.find((entry) => entry.id === 'app');
  assert.equal(refusal.status, 'warn');
  assert.equal(refusedResult.ok, true);
  assert.match(refusal.detail, /did not accept the sign-in of the Rayfin CLI \(HTTP 401\).*another account or tenant/);
  assert.match(refusal.fix, /npx rayfin login status.*npx rayfin login --tenant tenant, then: node scripts\/smoke\.mjs$/);
  const broken = depsFor({ caller: async () => { throw new Error('the function agentTurn answered HTTP 500'); } });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner' }, broken.deps)).app, 'fail');
  const noKey = depsFor({ state: stateOf((state) => { delete state.rayfin.publishableKey; return state; }) });
  assert.equal(idsOf(await runSmoke({ environment: 'cuplanner' }, noKey.deps)).app, undefined);
  const outside = depsFor({ state: stateOf((state) => { delete state.azure; state.rayfin.foundryEndpoint = ENDPOINT; return state; }) });
  const own = await runSmoke({ environment: 'cuplanner' }, outside.deps);
  assert.equal(idsOf(own).azure, undefined, 'a project that was named has no Azure resources of this deployment to look at');
  assert.equal(idsOf(own).agent, 'ok', 'but its agent is looked at');
  assert.match(formatSmoke([{ id: 'x', label: 'Thing', status: 'fail', detail: 'broke', fix: 'mend it' }]), /\[FAIL\] Thing {2}broke\n {9}-> mend it\n\n1 problem found\./);
});
