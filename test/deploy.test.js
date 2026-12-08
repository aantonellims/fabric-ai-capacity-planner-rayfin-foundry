import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  PHASES, agentName, agentSecrets, applyPhase, applyRecordedNames, askForCapacity, azureParameters, azureRecord, chosenNames, ensureOwnResourceGroup, ensureWorkspace, fittedCapacity, helpText,
  nextStepAfterProvision, openingLines, optionProblems, parseArgs, rayfinUpEnv, recordWorkspace, rememberedCapacity, resolveSources, resolveWorkspace, summaryLines, writeFrontendEnv, deploysApp, PAUSED_CAPACITY,
} from '../scripts/deploy.mjs';
import { DEFAULT_MODEL } from '../scripts/lib/model.mjs';
import { FUAM_NOT_GIVEN } from '../scripts/lib/fuam.mjs';
import { ALLOW_ALL_WARNING, ALLOW_LIST_NOT_GIVEN, allowListValue } from '../scripts/lib/allowlist.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const WS = 'aaaaaaaa-1111-4111-8111-111111111111';
const MODEL = 'bbbbbbbb-2222-4222-8222-222222222222';
const PIPE = 'cccccccc-3333-4333-8333-333333333333';
const CAP = 'dddddddd-4444-4444-8444-444444444444';
const SUB = 'eeeeeeee-5555-4555-8555-555555555555';

const parse = (...args) => parseArgs(['--subscription', SUB, ...args]);
const quiet = () => {};

// ---------- the options ----------
test('the defaults are the ones the documentation gives, and a model that is known by name needs no version', () => {
  const options = parse();
  assert.equal(options.environment, 'cuplanner');
  assert.equal(options.location, 'swedencentral');
  assert.equal(options.model, 'gpt-6.1-terra');
  assert.equal(options.modelVersion, '2026-10-26');
  assert.equal(options.modelCapacity, '600');
  assert.equal(options.modelCapacityAuto, true, 'the default capacity may be lowered to the quota that is free');
  assert.equal(options.workspaceName, 'AI Capacity Planner');
  assert.equal(parse('--model-capacity', '150').modelCapacityAuto, false, 'a capacity that was asked for is never lowered');
  assert.equal(parse('--model', 'another-model').modelVersion, undefined, 'a model the scripts do not list has no version of theirs');
  assert.equal(parse('--model', 'gpt-6.1-sol').modelVersion, '2026-09-29', 'a listed model has its version');
  assert.equal(parse('--model', 'gpt-6.1-terra', '--model-version', '2026-10-27').modelVersion, '2026-10-27', 'and another version of it can be asked for');
  assert.deepEqual(optionProblems(parse('--skip-fuam', '--allow-all-models')), []);
  assert.deepEqual(optionProblems(parse('--skip-fuam', '--allow-all-models', '--model', 'gpt-6.1-sol')), [], 'the second model of the list is accepted');
  assert.deepEqual(optionProblems(parse('--allow-all-models')), [FUAM_NOT_GIVEN], 'FUAM has to be named: nothing is looked for by itself');
  assert.deepEqual(optionProblems(parse('--skip-fuam')), [ALLOW_LIST_NOT_GIVEN], 'and so do the models the app may read');
});

test('a model that is not in the list is refused with the list before anything is created, unless step 1 is not run', () => {
  const refused = optionProblems(parse('--skip-fuam', '--allow-all-models', '--model', 'gpt-5.5'));
  assert.equal(refused.length, 1);
  assert.match(refused[0], /^--model "gpt-5\.5" is not a model this project deploys\. The models are: gpt-6\.1-terra \(validated, retires 2027-10-26\), gpt-6\.1-sol \(validated, retires 2028-03-11\)\. /);
  assert.match(refused[0], /--foundry-endpoint <url>/, 'and the way to run another model');
  assert.deepEqual(optionProblems(parse('--skip-fuam', '--allow-all-models', '--model', 'gpt-5.5'), 'rayfin'), [], 'step 2 does not deploy a model');
  assert.deepEqual(optionProblems(parse('--skip-fuam', '--allow-all-models', '--model', 'gpt-5.5', '--foundry-endpoint', 'https://a.services.ai.azure.com/api/projects/p')), [], 'a run on a project of its own does not deploy one');
  assert.match(optionProblems(parse('--model', 'constructor', '--skip-fuam', '--allow-all-models'), 'provision')[0], /is not a model this project deploys/);
  assert.match(helpText('provision'), /--model <name> +The model to deploy: gpt-6\.1-terra \(validated, retires 2027-10-26\), gpt-6\.1-sol \(validated, retires 2028-03-11\)/);
  assert.match(helpText('provision'), /--model-version <version> +The version of the model to deploy/);
});

test('an unknown option, a missing value and a stray argument are refused with their name', () => {
  assert.throws(() => parse('--no-such-option'), /Unknown option: --no-such-option/);
  assert.throws(() => parse('--environment'), /Missing value for --environment/);
  assert.throws(() => parse('--environment', '--skip-azure'), /Missing value for --environment/);
  assert.throws(() => parse('stray'), /Unexpected argument: stray/);
});

test('each step refuses the options of the other, and says which script takes them', () => {
  assert.throws(() => parseArgs(['--capacity-name', 'x'], 'provision'), /--capacity-name is not an option of scripts\/provision\.mjs.*deploy-rayfin\.mjs/s);
  assert.throws(() => parseArgs(['--skip-fuam'], 'provision'), /belongs to step 2/);
  assert.throws(() => parseArgs(['--model', 'gpt-5.5'], 'rayfin'), /--model is not an option of scripts\/deploy-rayfin\.mjs.*provision\.mjs/s);
  assert.throws(() => parseArgs(['--skip-rayfin'], 'provision'), /only exists on scripts\/deploy\.mjs/);
  assert.throws(() => parseArgs(['--skip-rayfin'], 'rayfin'), /only exists on scripts\/deploy\.mjs/);
  assert.doesNotThrow(() => parseArgs(['--subscription', SUB, '--capacity-name', 'x', '--model', 'gpt-5.5', '--skip-rayfin'], 'all'));
  assert.doesNotThrow(() => parseArgs(['--foundry-endpoint', 'https://a.services.ai.azure.com/api/projects/p'], 'rayfin'));
});

test('a run of both steps that names a Foundry project leaves step 1 out, as step 2 on its own does', () => {
  const project = 'https://acct-1.services.ai.azure.com/api/projects/my_project';
  const both = applyPhase(parse('--fuam-workspace', 'FUAM', '--foundry-endpoint', project), 'all');
  assert.equal(both.skipAzure, true, 'no second Foundry account and model deployment that the app would never use');
  assert.equal(both.skipAgents, true);
  assert.notEqual(both.skipRayfin, true, 'step 2 still runs');
  const plain = applyPhase(parse('--fuam-workspace', 'FUAM'), 'all');
  assert.notEqual(plain.skipAzure, true, 'without the option step 1 runs');
  assert.notEqual(plain.skipAgents, true);
  const stepTwo = applyPhase(parseArgs(['--fuam-workspace', 'FUAM'], 'rayfin'), 'rayfin');
  assert.equal(stepTwo.skipAzure, true);
  assert.equal(stepTwo.skipAgents, true);
  const stepOne = applyPhase(parseArgs(['--subscription', SUB], 'provision'), 'provision');
  assert.equal(stepOne.skipRayfin, true);
  assert.notEqual(stepOne.skipAzure, true);
});

test('every option the help shows is accepted by the step it is shown for', () => {
  for (const phase of Object.keys(PHASES)) {
    const text = helpText(phase);
    assert.match(text, new RegExp(`Usage: node scripts/${PHASES[phase].script.replace('.', '\\.')}`), `the usage line of ${phase}`);
    const listed = [...text.matchAll(/^ {2}(--[a-z-]+)( <[^>]+>)?/gm)];
    assert.ok(listed.length > 6, `${phase} lists its options`);
    for (const [, flag, value] of listed) {
      assert.doesNotThrow(() => parseArgs(value ? [flag, 'x'] : [flag], phase), `${flag} in the help of ${phase}`);
    }
  }
  assert.match(helpText('all'), /--skip-rayfin/);
  assert.doesNotMatch(helpText('provision'), /--capacity-name|--skip-rayfin|--foundry-endpoint/);
  assert.doesNotMatch(helpText('rayfin'), /--model-capacity|--skip-azure|--what-if/);
});

test('options that cannot work together or are not in the shape Azure and Fabric accept are found before anything is created', () => {
  // The options of a run that names FUAM and the models it may read, unless a test says otherwise: without them every run is refused (the tests after this one).
  const problems = (...args) => optionProblems(parse('--fuam-workspace', 'FUAM', ...(args.includes('--allowed-models') ? [] : ['--allow-all-models']), ...args)).join('\n');
  assert.match(problems('--environment', 'Bad_Name'), /--environment must be 3-20 lowercase/);
  assert.match(problems('--capacity-id', CAP, '--capacity-name', 'x'), /not both/);
  assert.match(problems('--capacity-metrics-model-id', MODEL), /go together/);
  assert.match(problems('--workspace-id', 'nope'), /--workspace-id "nope" is not a GUID/);
  assert.match(problems('--allowed-models', `${MODEL},nope`), /--allowed-models must be semantic model ids/);
  assert.equal(problems('--allowed-models', `${MODEL}, ${WS}`), '');
  assert.match(problems('--foundry-endpoint', 'https://example.com/api/projects/p'), /not the address of a Foundry project/);
  assert.equal(problems('--foundry-endpoint', 'https://acct-1.services.ai.azure.com/api/projects/my_project'), '');
  assert.match(problems('--foundry-endpoint', 'https://acct-1.services.ai.azure.com/api/projects/my_project', '--what-if'), /--what-if previews the Azure part, which --foundry-endpoint leaves out/);
  assert.match(problems('--foundry-endpoint', 'https://acct-1.services.ai.azure.com/api/projects/my_project', '--skip-rayfin'), /nothing would be deployed/);
  assert.match(problems('--service-principal', '-bad'), /--service-principal must start/);
  assert.match(problems('--capacity-events-database', 'db'), /needs --capacity-events-uri/);
  assert.match(problems('--capacity-events-uri', 'https://example.com'), /not the query address of a Fabric KQL database/);
  assert.equal(problems('--capacity-events-uri', 'https://abc-123.z4.kusto.fabric.microsoft.com'), '');
  assert.match(problems('--resource-group', 'bad name'), /--resource-group "bad name" is not a valid name/);
  assert.match(problems('--foundry-name', 'Upper'), /--foundry-name "Upper" is not a valid name/);
});

test('a run that does not say where FUAM is is refused before anything is called, unless it goes without FUAM or never reaches step 2', () => {
  const bare = (...args) => optionProblems(parse('--allow-all-models', ...args)).join('\n');
  assert.equal(bare(), FUAM_NOT_GIVEN);
  assert.equal(bare('--fuam-workspace', 'FUAM'), '', 'a name is enough: the model is FUAM_Core_SM unless --fuam-model says otherwise');
  assert.equal(bare('--fuam-workspace', WS, '--fuam-model', MODEL), '', 'ids do as well as names');
  assert.equal(bare('--skip-fuam'), '');
  assert.equal(bare('--fuam-workspace', '  '), FUAM_NOT_GIVEN, 'a blank value is no value');
  assert.match(bare('--skip-fuam', '--fuam-workspace', 'FUAM'), /--skip-fuam cannot be combined with --fuam-workspace or --fuam-model/);
  assert.match(bare('--skip-fuam', '--fuam-model', 'FUAM_Core_SM'), /--skip-fuam cannot be combined/);
  assert.equal(bare('--fuam-model', 'FUAM_Core_SM'), '--fuam-model needs --fuam-workspace.');
  // Only step 2 reads FUAM.
  assert.equal(bare('--skip-rayfin'), '', 'a run that stops before the Fabric app does not need it');
  assert.equal(bare('--what-if'), '', 'a preview of the Azure part does not need it');
  assert.deepEqual(optionProblems(parseArgs(['--subscription', SUB], 'provision'), 'provision'), []);
  assert.deepEqual(optionProblems(parseArgs(['--allow-all-models'], 'rayfin'), 'rayfin'), [FUAM_NOT_GIVEN], 'step 2 on its own needs it');
  assert.deepEqual(optionProblems(parseArgs(['--skip-fuam', '--allow-all-models'], 'rayfin'), 'rayfin'), []);
  assert.deepEqual(optionProblems(parseArgs(['--fuam-workspace', 'FUAM', '--allow-all-models'], 'rayfin'), 'rayfin'), []);
  assert.throws(() => parseArgs(['--subscription', SUB, '--fuam-workspace', 'FUAM'], 'provision'), /belongs to step 2/);
  assert.throws(() => parseArgs(['--fuam-workspace-id', WS, '--fuam-model-id', MODEL], 'rayfin'), /Unknown option: --fuam-workspace-id/, 'the options that took the ids are gone');
});

test('a run that deploys the app needs exactly one of --allowed-models and --allow-all-models, and says what each means', () => {
  const run = (phase, ...args) => optionProblems(parseArgs(phase === 'provision' ? ['--subscription', SUB, ...args] : ['--subscription', SUB, '--fuam-workspace', 'FUAM', ...args], phase), phase);
  assert.deepEqual(run('all'), [ALLOW_LIST_NOT_GIVEN]);
  assert.deepEqual(run('rayfin'), [ALLOW_LIST_NOT_GIVEN]);
  assert.deepEqual(run('all', '--allowed-models', `${MODEL}, ${WS.toUpperCase()}`), [], 'ids in any letter case, with spaces');
  assert.deepEqual(run('all', '--allow-all-models'), []);
  assert.deepEqual(run('rayfin', '--allow-all-models'), []);
  assert.match(run('all', '--allowed-models', MODEL, '--allow-all-models').join('\n'), /--allowed-models or --allow-all-models, not both/);
  assert.match(run('all', '--allowed-models', `${MODEL},nope`).join('\n'), /--allowed-models must be semantic model ids \(GUIDs\) separated by commas: "nope" is not one/);
  assert.match(run('all', '--allowed-models', '').join('\n'), /--allowed-models must be semantic model ids/, 'a blank list is not a choice');
  // Step 1 never sets the secret, and a run that stops before step 2 does not need the choice; a choice that is given is still checked.
  assert.deepEqual(run('provision'), []);
  assert.deepEqual(run('all', '--skip-rayfin'), []);
  assert.deepEqual(run('all', '--what-if'), []);
  assert.match(run('all', '--skip-rayfin', '--allowed-models', 'nope').join('\n'), /--allowed-models must be semantic model ids/);
  assert.throws(() => parseArgs(['--subscription', SUB, '--allow-all-models'], 'provision'), /--allow-all-models is not an option of scripts\/provision\.mjs.*belongs to step 2/s);
  assert.equal(deploysApp(parseArgs(['--subscription', SUB]), 'all'), true);
  assert.equal(deploysApp(parseArgs(['--subscription', SUB, '--skip-rayfin']), 'all'), false);
  assert.equal(deploysApp(parseArgs([], 'rayfin'), 'rayfin'), true);
  assert.equal(deploysApp(parseArgs(['--subscription', SUB]), 'provision'), false);
});

// ---------- Azure ----------
test('the template is given a name only when one was chosen, and always the principal that gets the Azure AI User role', () => {
  const principal = { id: '66666666-6666-4666-8666-666666666666', type: 'User' };
  assert.deepEqual(azureParameters(parse(), principal), [
    'environmentName=cuplanner', 'location=swedencentral', 'modelName=gpt-6.1-terra', 'modelVersion=2026-10-26', 'modelCapacity=600',
    `deployerPrincipalId=${principal.id}`, 'deployerPrincipalType=User',
  ]);
  const named = azureParameters(parse('--resource-group', 'rg-x', '--foundry-name', 'acct-x', '--foundry-project', 'proj-x', '--model-deployment', 'dep-x'), { id: principal.id, type: 'ServicePrincipal' });
  for (const entry of ['resourceGroupName=rg-x', 'accountName=acct-x', 'projectName=proj-x', 'modelDeploymentName=dep-x', 'deployerPrincipalType=ServicePrincipal']) assert.ok(named.includes(entry), entry);
});

test('a name chosen on the first run is kept on the next, and another name for the same environment is refused', () => {
  const state = { azure: { resourceGroupName: 'rg-x', accountName: 'acct-x', projectName: 'proj-x', chosen: { resourceGroup: 'rg-x', foundryName: 'acct-x', modelDeployment: 'dep-x' } } };
  const again = parse();
  applyRecordedNames(again, state);
  assert.equal(again.resourceGroup, 'rg-x');
  assert.equal(again.foundryName, 'acct-x');
  assert.equal(again.modelDeployment, 'dep-x');
  assert.equal(again.foundryProject, undefined, 'a name that was never chosen stays the template\'s');
  const same = parse('--resource-group', 'rg-x');
  assert.doesNotThrow(() => applyRecordedNames(same, state));
  assert.throws(() => applyRecordedNames(parse('--resource-group', 'rg-y'), state), /already has the resource group "rg-x".*second set.*teardown/s);
  assert.throws(() => applyRecordedNames(parse('--foundry-project', 'other'), state), /Foundry project "proj-x"/);
  assert.deepEqual(chosenNames(parse('--resource-group', 'rg-x')), { resourceGroup: 'rg-x' });
  assert.deepEqual(chosenNames(parse()), {});
});

test('a rerun keeps the capacity that is deployed, a capacity that was asked for wins, and the quota that is free lowers only the default', () => {
  const state = { azure: { modelCapacity: 120, modelDeploymentName: DEFAULT_MODEL } };
  assert.equal(rememberedCapacity(parse(), state), '120');
  assert.equal(rememberedCapacity(parse('--model-capacity', '300'), state), '300');
  assert.equal(rememberedCapacity(parse(), {}), '600');
  assert.equal(rememberedCapacity(parse('--model-deployment', 'other'), state), '600', 'a new model deployment is its own quota');
  assert.equal(fittedCapacity(parse(), [{ id: 'quota', capacity: 250 }]), '250');
  assert.equal(fittedCapacity(parse('--model-capacity', '300'), [{ id: 'quota', capacity: 250 }]), '300');
  assert.equal(fittedCapacity(parse(), [{ id: 'quota' }, { id: 'tools', capacity: 5 }]), '600');
  const record = azureRecord(parse('--resource-group', 'rg-x'), { resourceGroupName: 'rg-x', projectEndpoint: 'https://a.services.ai.azure.com/api/projects/p' }, 'tenant-1');
  assert.deepEqual(record, { subscription: SUB, tenantId: 'tenant-1', resourceGroupName: 'rg-x', projectEndpoint: 'https://a.services.ai.azure.com/api/projects/p', modelCapacity: 600, chosen: { resourceGroup: 'rg-x' } });
  assert.equal('chosen' in azureRecord(parse(), {}, 't'), false);
});

test('a resource group that was chosen is only used when this deployment owns it, and a lookup that fails stops the run', () => {
  const answer = (map) => (args) => map[args[1]] ?? { status: 1, stderr: 'unexpected' };
  const options = parse('--resource-group', 'rg-x');
  assert.doesNotThrow(() => ensureOwnResourceGroup(parse(), () => { throw new Error('nothing is looked up without the option'); }));
  assert.doesNotThrow(() => ensureOwnResourceGroup(options, answer({ exists: { status: 0, stdout: 'false\n' } })), 'a group that does not exist is created');
  assert.doesNotThrow(() => ensureOwnResourceGroup(options, answer({
    exists: { status: 0, stdout: 'true\n' }, show: { status: 0, stdout: JSON.stringify({ tags: { workload: 'ai-capacity-planner', environment: 'cuplanner' } }) },
  })));
  assert.throws(() => ensureOwnResourceGroup(options, answer({
    exists: { status: 0, stdout: 'true\n' }, show: { status: 0, stdout: JSON.stringify({ tags: { workload: 'something-else' } }) },
  })), /not this deployment's.*workload=ai-capacity-planner.*choose another --resource-group/s);
  assert.throws(() => ensureOwnResourceGroup(options, answer({ exists: { status: 0, stdout: 'true' }, show: { status: 0, stdout: '{}' } })), /not this deployment's/);
  assert.throws(() => ensureOwnResourceGroup(options, answer({ exists: { status: 1, stderr: 'WARNING x\nAuthorizationFailed: no' } })), /Could not check.*AuthorizationFailed/s);
  assert.throws(() => ensureOwnResourceGroup(options, answer({ exists: { status: 0, stdout: 'true' }, show: { status: 1, stderr: 'boom' } })), /Could not read the tags.*boom/s);
});

// ---------- the Fabric workspace ----------
const capacity = (id, displayName, state = 'Active', sku = 'F8') => ({ id, displayName, state, sku, region: 'West Europe' });
function fakeFabric({ capacities = [], workspaces = [], created } = {}) {
  const calls = [];
  const request = async (method, route, body, options) => {
    calls.push({ method, route, body, options });
    if (method === 'GET' && route.startsWith('/capacities')) return { status: 200, json: { value: capacities } };
    if (method === 'GET' && route.startsWith('/workspaces')) return { status: 200, json: { value: workspaces } };
    if (method === 'POST' && route === '/workspaces') return created ?? { status: 201, json: { id: WS } };
    return { status: 404, json: {} };
  };
  return { request, calls };
}

test('a workspace that is named is used as it is, and one that has the name is found again instead of created', async () => {
  const none = fakeFabric();
  assert.deepEqual(await ensureWorkspace(parse('--workspace-id', WS), { fabric: none.request, log: quiet }), { id: WS, created: false });
  assert.equal(none.calls.length, 0, 'nothing is asked of Fabric');

  const existing = fakeFabric({ capacities: [capacity(CAP, 'cap')], workspaces: [{ id: WS, displayName: 'AI Capacity Planner' }, { id: MODEL, displayName: 'Other' }] });
  assert.deepEqual(await ensureWorkspace(parse(), { fabric: existing.request, log: quiet }), { id: WS, name: 'AI Capacity Planner', created: false });
  assert.equal(existing.calls.some((call) => call.method === 'POST'), false);

  const twice = fakeFabric({ capacities: [capacity(CAP, 'cap')], workspaces: [{ id: WS, displayName: 'AI Capacity Planner' }, { id: MODEL, displayName: 'AI Capacity Planner' }] });
  await assert.rejects(() => ensureWorkspace(parse(), { fabric: twice.request, log: quiet }), /More than one workspace has this name/);
});

test('a new workspace is created on the capacity that was named or is the only one usable, and the tenant is checked first with the token that creates it', async () => {
  const order = [];
  const fake = fakeFabric({ capacities: [capacity(CAP, 'Cap One'), capacity(WS, 'Paused', 'Inactive')] });
  const spoken = [];
  const made = await ensureWorkspace(parse(), { fabric: fake.request, log: (line) => spoken.push(line), assertTenant: () => order.push('tenant'), token: () => { order.push('token'); return 'the-token'; } });
  assert.deepEqual(made, { id: WS, name: 'AI Capacity Planner', created: true });
  assert.deepEqual(order, ['token', 'tenant'], 'the token is taken, then the tenant checked, then the workspace created');
  const post = fake.calls.find((call) => call.method === 'POST');
  assert.deepEqual(post.body, { displayName: 'AI Capacity Planner', capacityId: CAP });
  assert.deepEqual(post.options, { token: 'the-token' });
  assert.match(spoken.join('\n'), /Using the Fabric capacity "Cap One"/);

  const byName = fakeFabric({ capacities: [capacity(CAP, 'Cap One'), capacity(MODEL, 'Cap Two')] });
  await ensureWorkspace(parse('--capacity-name', 'cap two'), { fabric: byName.request, log: quiet, token: () => 't' });
  assert.equal(byName.calls.find((call) => call.method === 'POST').body.capacityId, MODEL, 'the name is matched whatever its letter case');

  const byId = fakeFabric({ capacities: [capacity(CAP, 'Cap One'), capacity(MODEL, 'Cap Two')] });
  await ensureWorkspace(parse('--capacity-id', WS), { fabric: byId.request, log: quiet, token: () => 't' });
  assert.equal(byId.calls.some((call) => call.route.startsWith('/capacities')), false, 'a capacity id needs no look-up');
});

test('with no capacity that can be used, or too many, the run stops and names the options that choose one', async () => {
  const paused = fakeFabric({ capacities: [capacity(CAP, 'Cap One', 'Inactive')] });
  await assert.rejects(() => ensureWorkspace(parse(), { fabric: paused.request, log: quiet }), /paused.*Cap One.*--capacity-name <name>, --capacity-id <id>/s);
  const several = fakeFabric({ capacities: [capacity(CAP, 'Cap One'), capacity(MODEL, 'Cap Two')] });
  await assert.rejects(() => ensureWorkspace(parse(), { fabric: several.request, log: quiet }), /More than one Fabric capacity is active.*--workspace-id/s);
  await assert.rejects(() => ensureWorkspace(parse('--capacity-name', 'nope'), { fabric: several.request, log: quiet }), /No Fabric capacity you can use is called "nope"/);
  const refused = fakeFabric({ capacities: [capacity(CAP, 'Cap One')], created: { status: 403, json: { error: 'no' } } });
  await assert.rejects(() => ensureWorkspace(parse(), { fabric: refused.request, log: quiet, token: () => 't' }), /Creating the Fabric workspace failed \(HTTP 403\)/);
});

test('a person at the terminal is asked which capacity to use only when it is undecided and there is more than one', async () => {
  const several = fakeFabric({ capacities: [capacity(CAP, 'B cap'), capacity(MODEL, 'A cap'), capacity(WS, 'Paused', 'Inactive')] });
  const asked = [];
  const ask = async (question, choices) => { asked.push(choices); return 0; };
  assert.equal(await askForCapacity(parse(), { fabric: several.request, interactive: true, ask, log: quiet }), MODEL, 'the list is sorted by name and the first is chosen');
  assert.equal(asked[0].length, 2, 'paused capacities are not offered');
  assert.equal(await askForCapacity(parse(), { fabric: several.request, interactive: false, ask, log: quiet }), undefined, 'nobody to ask in a pipeline');
  assert.equal(await askForCapacity(parse('--capacity-name', 'x'), { fabric: several.request, interactive: true, ask, log: quiet }), undefined);
  assert.equal(await askForCapacity(parse('--workspace-id', WS), { fabric: several.request, interactive: true, ask, log: quiet }), undefined);
  const one = fakeFabric({ capacities: [capacity(CAP, 'Only')] });
  assert.equal(await askForCapacity(parse(), { fabric: one.request, interactive: true, ask, log: quiet }), undefined);
  await assert.rejects(() => askForCapacity(parse(), { fabric: several.request, interactive: true, ask: async () => undefined, log: quiet }), /No Fabric capacity was chosen/);
});

test('a workspace is recorded as soon as it is known, and one the deployment created is still remembered as created on a rerun', async () => {
  assert.deepEqual(recordWorkspace(undefined, { id: WS, created: true }), { workspaceId: WS, workspaceCreated: true });
  assert.deepEqual(recordWorkspace({ workspaceId: WS, workspaceCreated: true }, { id: WS, created: false }), { workspaceId: WS, workspaceCreated: true });
  assert.deepEqual(recordWorkspace({ workspaceId: MODEL, workspaceCreated: true }, { id: WS, created: false }), { workspaceId: WS, workspaceCreated: false }, 'another workspace is not this one');

  const checks = [];
  const state = {};
  const saved = [];
  const found = await resolveWorkspace(parse(), state, { assertTenant: () => checks.push('tenant'), ensure: async () => ({ id: WS, created: false }), save: (value) => saved.push(structuredClone(value)) });
  assert.equal(found.id, WS);
  assert.deepEqual(checks, ['tenant', 'tenant'], 'a workspace that was only looked up is checked before it is recorded');
  assert.equal(saved.length, 1);
  assert.equal(state.rayfin.workspaceId, WS);
  checks.length = 0;
  await resolveWorkspace(parse('--workspace-id', WS), {}, { assertTenant: () => checks.push('tenant'), ensure: async () => ({ id: WS, created: false }), save: quiet });
  assert.deepEqual(checks, ['tenant'], 'nothing is looked up when the id is given');
  checks.length = 0;
  await resolveWorkspace(parse(), {}, { assertTenant: () => checks.push('tenant'), ensure: async () => ({ id: WS, created: true }), save: quiet });
  assert.deepEqual(checks, ['tenant'], 'the check of a created workspace happens inside ensureWorkspace');
});

// ---------- what the app reads ----------
function sourcesFabric({ models = [{ type: 'SemanticModel', displayName: 'FUAM_Core_SM', id: MODEL }], pipelines = [{ displayName: 'Load_Capacity_Metrics_E2E', id: PIPE }] } = {}, asked = []) {
  return async (method, route) => {
    asked.push(`${method} ${route}`);
    if (route === '/workspaces') return { status: 200, json: { value: [{ id: WS, displayName: 'FUAM' }, { id: CAP, displayName: 'Sales' }] } };
    if (route === `/workspaces/${WS}/items?type=SemanticModel`) return { status: 200, json: { value: models } };
    if (route.startsWith(`/workspaces/${WS}/items?type=DataPipeline`)) return { status: 200, json: { value: pipelines } };
    if (route === `/workspaces/${WS}`) return { status: 200, json: { displayName: 'FUAM' } };
    if (route === `/workspaces/${WS}/items/${MODEL}`) return { status: 200, json: { type: 'SemanticModel', displayName: 'FUAM_Core_SM' } };
    return { status: 404, json: {} };
  };
}

test('FUAM is looked up where the options say it is, with the pipeline that refreshes it, by names or by ids, or left out, and it is never looked for when it is not named', async () => {
  const said = [];
  const asked = [];
  const found = await resolveSources(parse('--fuam-workspace', 'FUAM'), { fabric: sourcesFabric({}, asked), log: (line) => said.push(line) });
  assert.deepEqual(found.fuam, { workspaceId: WS, workspaceName: 'FUAM', modelId: MODEL, modelName: 'FUAM_Core_SM', pipelineId: PIPE }, 'FUAM_Core_SM, in the workspace that was named');
  assert.equal(found.capacityMetrics, undefined);
  assert.match(said.join('\n'), /FUAM: FUAM_Core_SM in "FUAM", with its refresh pipeline/);
  assert.ok(!asked.some((route) => route.includes('/catalog/search')), 'the catalog is not searched');

  const noPipeline = await resolveSources(parse('--fuam-workspace', 'FUAM'), { fabric: sourcesFabric({ pipelines: [] }), log: (line) => said.push(line) });
  assert.equal(noPipeline.fuam.pipelineId, undefined);
  assert.match(said.at(-1), /Load_Capacity_Metrics_E2E was not found/);

  const askedByIds = [];
  const byIds = await resolveSources(parse('--fuam-workspace', WS, '--fuam-model', MODEL), { fabric: sourcesFabric({ models: [] }, askedByIds), log: quiet });
  assert.equal(byIds.fuam.modelId, MODEL, 'ids given are used as they are');
  assert.ok(!askedByIds.includes('GET /workspaces') && !askedByIds.some((route) => route.includes('type=SemanticModel')), 'nothing is listed when ids are given');
  const renamed = await resolveSources(parse('--fuam-workspace', 'FUAM', '--fuam-model', 'fuam_core_sm'), { fabric: sourcesFabric(), log: quiet });
  assert.equal(renamed.fuam.modelId, MODEL, 'a model name is matched whatever its letter case');

  const skipped = await resolveSources(parse('--skip-fuam'), { fabric: sourcesFabric(), log: (line) => said.push(line) });
  assert.deepEqual(skipped, {});
  assert.match(said.at(-1), /FUAM is skipped/);

  const withMetrics = await resolveSources(parse('--skip-fuam', '--capacity-metrics-workspace-id', WS, '--capacity-metrics-model-id', MODEL), { fabric: sourcesFabric(), log: (line) => said.push(line) });
  assert.equal(withMetrics.capacityMetrics.modelName, 'FUAM_Core_SM');
  assert.match(said.at(-1), /a source that Microsoft does not support/);

  const notNamed = [];
  await assert.rejects(() => resolveSources(parse(), { fabric: sourcesFabric({}, notNamed), log: quiet }), /--fuam-workspace is needed.*does not look for FUAM by itself.*--skip-fuam/s);
  assert.deepEqual(notNamed, [], 'a run that does not say where FUAM is asks Fabric nothing');
  await assert.rejects(() => resolveSources(parse('--fuam-workspace', 'FUAM'), { fabric: sourcesFabric({ models: [] }), log: quiet }),
    /The workspace "FUAM" has no semantic model called "FUAM_Core_SM".*Check --fuam-workspace and --fuam-model.*--skip-fuam/s);
  await assert.rejects(() => resolveSources(parse('--fuam-workspace', 'Nowhere'), { fabric: sourcesFabric(), log: quiet }), /No workspace called "Nowhere" is available to this account/);
  await assert.rejects(() => resolveSources(parse('--fuam-workspace', MODEL, '--fuam-model', MODEL), { fabric: sourcesFabric(), log: quiet }), /is not available to this account/);
});

test('the frontend is told where FUAM is refreshed in a file git does not track, and the file goes when there is no FUAM', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cup-env-'));
  try {
    const file = join(dir, '.env.production.local');
    writeFrontendEnv({ workspaceId: WS, pipelineId: PIPE }, file);
    assert.equal(readFileSync(file, 'utf8').split('\n').filter((line) => line && !line.startsWith('#')).join('|'), `VITE_FUAM_WORKSPACE_ID=${WS}|VITE_FUAM_REFRESH_PIPELINE_ID=${PIPE}`);
    writeFrontendEnv({ workspaceId: WS }, file);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /PIPELINE/, 'a pipeline that was not found is not written');
    writeFrontendEnv(undefined, file);
    assert.equal(existsSync(file), false);
    writeFrontendEnv(undefined, file);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- the secrets and what is said ----------
test('the functions are given the project and the agent, the address without its closing slash, and always the models the app may read', () => {
  assert.deepEqual(agentSecrets('https://a.services.ai.azure.com/api/projects/p/', 'cu-planner-advisor', '*'), {
    FOUNDRY_PROJECT_ENDPOINT: 'https://a.services.ai.azure.com/api/projects/p', FOUNDRY_AGENT_NAME: 'cu-planner-advisor', ALLOWED_MODEL_IDS: '*',
  });
  assert.deepEqual(agentSecrets('https://a.services.ai.azure.com/api/projects/p', 'x', allowListValue({ allowedModels: ` ${MODEL.toUpperCase()}, ${WS}, ${MODEL} ` })), {
    FOUNDRY_PROJECT_ENDPOINT: 'https://a.services.ai.azure.com/api/projects/p', FOUNDRY_AGENT_NAME: 'x', ALLOWED_MODEL_IDS: `${MODEL},${WS}`,
  });
  assert.deepEqual(Object.keys(agentSecrets('https://a.services.ai.azure.com/api/projects/p', 'x', '*')), ['FOUNDRY_PROJECT_ENDPOINT', 'FOUNDRY_AGENT_NAME', 'ALLOWED_MODEL_IDS'], 'in the order they are set');
  assert.equal(agentName(), 'cu-planner-advisor', 'the agent the app calls is the one of agent/agent.json');
});

test('what a run ends with tells where the app is, what it is connected to and how to update and remove it, with the environment when it is not the default', () => {
  const result = { portalUrl: 'https://app.fabric.microsoft.com/example', foundryEndpoint: 'https://a.services.ai.azure.com/api/projects/p', fuam: { modelName: 'FUAM_Core_SM', workspaceName: 'FUAM' } };
  const text = summaryLines(parse('--allowed-models', `${MODEL},${WS}`), result).join('\n');
  assert.match(text, /Open the app in Fabric:\nhttps:\/\/app\.fabric\.microsoft\.com\/example/);
  assert.match(text, /Foundry project: https:\/\/a\.services\.ai\.azure\.com\/api\/projects\/p \(agent cu-planner-advisor\)/);
  assert.match(text, /FUAM: FUAM_Core_SM in "FUAM"/);
  assert.match(text, /Models the app may read: 2 semantic models/);
  assert.match(text, /Capacity Events: not connected \(add --capacity-events-uri/);
  assert.match(text, /node scripts\/teardown\.mjs --yes/);
  assert.doesNotMatch(text, /--environment/);

  const other = summaryLines(parse('--environment', 'team', '--allow-all-models'), { ...result, fuam: undefined, capacityEvents: { database: 'Capacity Utilization', expires: '2027-02-01' } }).join('\n');
  assert.match(other, /FUAM: not connected \(--skip-fuam\)/);
  assert.match(other, /Models the app may read: every semantic model the deployer can read \(--allow-all-models\)/);
  assert.match(other, /KQL database "Capacity Utilization".*expires on 2027-02-01/);
  assert.match(other, /node scripts\/teardown\.mjs --environment team --yes/);
  assert.match(text, /read access to FUAM's core semantic model/);
  assert.doesNotMatch(other, /read access to FUAM/, 'a deployment without FUAM does not ask people to read it');
  assert.match(other, /read access to the models they plan for\. Without FUAM the app takes the capacity's load typed by hand/);
  assert.match(nextStepAfterProvision(parse('--environment', 'team')).join('\n'), /node scripts\/deploy-rayfin\.mjs --environment team --fuam-workspace <name or id> --allowed-models <model ids>/);
  const next = nextStepAfterProvision(parse()).join('\n');
  assert.match(next, /node scripts\/deploy-rayfin\.mjs --fuam-workspace <name or id> --allowed-models <model ids>\n.*--skip-fuam/);
  assert.match(next, /Name the semantic models the app may read: --allowed-models <id>,<id>.*--allow-all-models/s);
});

test('a deployment that ends with a link to a paused capacity says what the portal does not (D-012): a "Getting started" page with no Live URL means the capacity is paused, and what to do', () => {
  const result = { portalUrl: 'https://app.fabric.microsoft.com/example', foundryEndpoint: 'https://a.services.ai.azure.com/api/projects/p', fuam: { modelName: 'FUAM_Core_SM', workspaceName: 'FUAM' } };
  for (const options of [parse('--allow-all-models'), parse('--environment', 'team', '--allowed-models', MODEL)]) {
    const text = summaryLines(options, result).join('\n');
    assert.ok(text.includes(PAUSED_CAPACITY), 'the end of step 2 says it');
    assert.ok(text.indexOf(PAUSED_CAPACITY) < text.indexOf('To update later'), 'before the lines about updating and removing');
  }
  assert.match(PAUSED_CAPACITY, /^If the link opens a "Getting started" page with no Live URL \(the Open button is greyed\), the Fabric capacity is paused: resume it in the Azure portal, then reload the page after one to two minutes \(the app was back 40 seconds and 1\.8 minutes after the capacity showed Active, in two tests\)\.$/);
});

// ---------- the scripts, as they are started ----------
const run = (script, ...args) => spawnSync(process.execPath, [join(repoRoot, 'scripts', script), ...args], { encoding: 'utf8', cwd: tmpdir(), timeout: 60_000 });

test('the scripts refuse bad input before any call to Azure or Fabric, with a message and a non-zero exit', () => {
  const help = run('deploy.mjs', '--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/deploy\.mjs/);
  const bare = run('deploy.mjs');
  assert.equal(bare.status, 1, 'step 1 and both steps need a subscription');
  assert.match(bare.stdout, /Required/);
  assert.equal(run('deploy-rayfin.mjs', '--help').status, 0);
  assert.equal(run('provision.mjs', '--help').status, 0);

  const model = run('deploy.mjs', '--subscription', SUB, '--skip-fuam', '--allow-all-models', '--model', 'another-model');
  assert.equal(model.status, 1);
  assert.match(model.stderr, /--model "another-model" is not a model this project deploys\. The models are: gpt-6\.1-terra \(validated, retires 2027-10-26\), gpt-6\.1-sol \(validated, retires 2028-03-11\)/);
  const mixed = run('provision.mjs', '--subscription', SUB, '--capacity-name', 'x');
  assert.equal(mixed.status, 1);
  assert.match(mixed.stderr, /belongs to step 2, scripts\/deploy-rayfin\.mjs/);
  const bad = run('deploy.mjs', '--subscription', SUB, '--skip-fuam', '--environment', 'NOT OK');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--environment must be 3-20 lowercase/);
  const whatIf = run('deploy.mjs', '--subscription', SUB, '--skip-azure', '--what-if');
  assert.equal(whatIf.status, 1);
  assert.match(whatIf.stderr, /--what-if cannot be combined with --skip-azure/);
  assert.match(optionProblems(parseArgs(['--subscription', SUB, '--skip-azure', '--what-if'])).join('\n'), /--what-if cannot be combined with --skip-azure/, 'it is an option problem, reported with the others whatever folder the project is in');

  // A run that does not say where FUAM is stops at once, whichever script it starts with; one that goes without FUAM, or only provisions Azure, is not stopped for it.
  for (const [script, args] of [['deploy.mjs', ['--subscription', SUB]], ['deploy-rayfin.mjs', ['--environment', 'cuplanner']]]) {
    const refused = run(script, ...args);
    assert.equal(refused.status, 1, script);
    assert.match(refused.stderr, /--fuam-workspace is needed: the name \(or id\) of the workspace that holds FUAM's core semantic model.*does not look for FUAM by itself.*--skip-fuam/s, script);
  }
  const both = run('deploy.mjs', '--subscription', SUB, '--skip-fuam', '--fuam-workspace', 'FUAM');
  assert.equal(both.status, 1);
  assert.match(both.stderr, /--skip-fuam cannot be combined with --fuam-workspace or --fuam-model/);
  assert.equal(run('provision.mjs', '--subscription', SUB, '--fuam-workspace', 'FUAM').status, 1, 'step 1 does not take FUAM');
  const asked = run('deploy.mjs', '--help');
  assert.match(asked.stdout, /--fuam-workspace <name\|id>.*Needed unless --skip-fuam/s);

  // The same for the models the app may read: neither option is refused at once, by both scripts that deploy the app, with what to do; step 1 does not need them. Another environment
  // name than the default is used, so that no state of this machine (a recorded choice) decides the outcome.
  for (const [script, args] of [['deploy.mjs', ['--subscription', SUB, '--skip-fuam']], ['deploy-rayfin.mjs', ['--skip-fuam']]]) {
    const refused = run(script, ...args, '--environment', 'refusaltest');
    assert.equal(refused.status, 1, script);
    assert.match(refused.stderr, /--allowed-models <id>,<id>.*GUID after \/semanticmodels\/.*--allow-all-models.*every semantic model that the person who deploys can read/s, script);
  }
  const twice = run('deploy.mjs', '--subscription', SUB, '--skip-fuam', '--environment', 'refusaltest', '--allowed-models', MODEL, '--allow-all-models');
  assert.equal(twice.status, 1);
  assert.match(twice.stderr, /--allowed-models or --allow-all-models, not both/);
  assert.equal(run('provision.mjs', '--help').status, 0);
  assert.match(asked.stdout, /--allowed-models <ids>.*Needed unless --allow-all-models/s);
  assert.match(asked.stdout, /--allow-all-models +Needed unless --allowed-models/);
});

test('a run opens by saying which code it deploys, which allow-list it keeps and, with --allow-all-models, what that lets people do', () => {
  const build = { version: '1.0.0', commit: 'abc1234', commitKnown: true };
  const all = openingLines(parse('--allow-all-models'), 'all', { build });
  assert.equal(all[0], 'AI Capacity Planner v1.0.0 (abc1234)');
  assert.equal(all.length, 2);
  assert.ok(all[1].startsWith(ALLOW_ALL_WARNING));
  assert.match(all[1], /the app's functions run as the person who deploys, not as the user/);
  assert.deepEqual(openingLines(parse('--allow-all-models', '--skip-rayfin'), 'all', { build }), ['AI Capacity Planner v1.0.0 (abc1234)'], 'a run that does not deploy the app says nothing about its models');
  assert.deepEqual(openingLines(parse('--allowed-models', MODEL), 'all', { build: { version: '1.0.0', commit: '', commitKnown: false }, reused: 'Reusing the allow-list recorded for this environment: 1 semantic model.' }),
    ['AI Capacity Planner v1.0.0', 'Reusing the allow-list recorded for this environment: 1 semantic model.']);
});

test('rayfin up, which builds the web site, is given the Rayfin sign-in and, when only git knows the commit, APP_COMMIT', () => {
  const fromGit = { version: '1.0.0', commit: 'abc1234', commitKnown: true, commitFromGit: true };
  assert.deepEqual(rayfinUpEnv({}, { tenant: 'tenant-1', token: () => 'tok', build: fromGit }), { RAYFIN_TOKEN: 'tok', RAYFIN_TENANT_ID: 'tenant-1', APP_COMMIT: 'abc1234' });
  assert.deepEqual(rayfinUpEnv({}, { tenant: 'tenant-1', token: () => 'tok', build: { ...fromGit, commitFromGit: false } }), { RAYFIN_TOKEN: 'tok', RAYFIN_TENANT_ID: 'tenant-1' });
  assert.deepEqual(rayfinUpEnv({ rayfinLogin: true }, { build: fromGit }), { APP_COMMIT: 'abc1234' }, 'the sign-in of the Rayfin CLI itself is used, and the commit is still handed over');
});
