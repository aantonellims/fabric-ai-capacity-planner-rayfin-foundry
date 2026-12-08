import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../scripts/deploy.mjs';
import { DEFAULT_CAPACITY, DEFAULT_MODEL, MIN_CAPACITY, MODELS } from '../scripts/lib/model.mjs';
import { TENANT_SETTINGS } from '../scripts/lib/tenant-settings.mjs';
import {
  NODE_FLOORS, NODE_HELP, atLeast, describeCapacity, eligibleCapacities, findCapacityByName, findModelDeployment, formatChecks, listCapacities, lookUpModelDeployment, lookUpResourceGroup, modelNotes,
  nodeNewer, nodeSupported, ownsResourceGroup, parseVersion, pickCapacity, quotaCheck, runPreflight,
} from '../scripts/preflight.mjs';

const SUB = '55555555-5555-4555-8555-555555555555';
const TENANT = '66666666-6666-4666-8666-666666666666';
const WS = '11111111-1111-4111-8111-111111111111';
const MODEL = '22222222-2222-4222-8222-222222222222';
const CAP = '44444444-4444-4444-8444-444444444444';

const capacity = (id, displayName, state = 'Active', sku = 'F8') => ({ id, displayName, state, sku, region: 'West Europe' });

test('versions are read from the text of the tools, and compared field by field', () => {
  assert.deepEqual(parseVersion('azd version 1.37.3 (commit abc)'), [1, 37, 3]);
  assert.equal(parseVersion('nothing here'), undefined);
  assert.equal(atLeast([1, 37, 0], [1, 37, 0]), true);
  assert.equal(atLeast([1, 36, 9], [1, 37, 0]), false);
  assert.equal(atLeast([2, 0, 0], [1, 99, 99]), true);
  assert.equal(atLeast(undefined, [1, 0, 0]), false);
  assert.equal(nodeSupported('v20.19.0'), true);
  assert.equal(nodeSupported('v20.11.0'), false, 'Vite 8, which builds the app, needs 20.19');
  assert.equal(nodeSupported('22.12.0'), true);
  assert.equal(nodeSupported('22.1.0'), false, 'and 22.12');
  assert.equal(nodeSupported('v24.0.0'), true);
  assert.equal(nodeSupported('v18.20.0'), false);
  assert.equal(nodeSupported('v23.0.0'), false);
  assert.equal(nodeNewer('v26.1.0'), true);
  assert.equal(nodeNewer('v24.1.0'), false);
});

test('only active F, trial and P capacities can host the app, and the one that is named is found whatever its letter case', () => {
  const all = [capacity(CAP, 'Cap One'), capacity(WS, 'Paused', 'Inactive'), capacity(MODEL, 'Embedded', 'Active', 'A4'), capacity('x', 'Trial', 'Active', 'FT1')];
  assert.deepEqual(eligibleCapacities(all).map((entry) => entry.displayName), ['Cap One', 'Trial']);
  assert.equal(describeCapacity(all[0]), 'Cap One (F8, West Europe)');
  assert.equal(findCapacityByName(all, ' cap one ').capacity.id, CAP);
  assert.match(findCapacityByName(all, 'Paused').reason, /Paused is Inactive\. Resume it/);
  assert.match(findCapacityByName(all, 'Embedded').reason, /A4, which cannot host Fabric items/);
  assert.match(findCapacityByName(all, 'nope').reason, /No Fabric capacity you can use is called "nope"\. The ones that can be used are:\n {2}- Cap One/);
  assert.match(findCapacityByName([capacity(CAP, 'Dup'), capacity(WS, 'dup')], 'DUP').reason, /More than one Fabric capacity is called "DUP"/);
  assert.equal(pickCapacity([all[0]]).capacity.id, CAP);
  assert.match(pickCapacity(all).reason, /More than one Fabric capacity is active/);
  const unordered = [capacity(WS, 'Zeta'), capacity(CAP, 'alpha'), capacity(MODEL, 'Mid')];
  assert.deepEqual(pickCapacity(unordered).reason.split('\n').slice(1).map((line) => line.trim().split(' ')[1]), ['alpha', 'Mid', 'Zeta'], 'the same list in the same order whatever order Fabric answered in');
  assert.match(pickCapacity([all[1]]).reason, /paused.*Paused.*Resume one/s);
  assert.match(pickCapacity([]).reason, /No Fabric capacity \(F SKU, trial or P1\+\) is available/);
});

test('the capacities are listed page after page, and a refusal is reported with its status', async () => {
  const seen = [];
  const request = async (method, route) => {
    seen.push(route);
    return route.includes('continuationToken=next%201')
      ? { status: 200, json: { value: [capacity(WS, 'Two')] } }
      : { status: 200, json: { value: [capacity(CAP, 'One')], continuationToken: 'next 1' } };
  };
  assert.deepEqual((await listCapacities(request)).map((entry) => entry.displayName), ['One', 'Two']);
  assert.deepEqual(seen, ['/capacities', '/capacities?continuationToken=next%201']);
  await assert.rejects(() => listCapacities(async () => ({ status: 401, json: {} })), /Could not list Fabric capacities \(HTTP 401\)/);
});

test('a resource group is the deployment\'s own only when it carries both tags, and a lookup says whether the group is missing or could not be read', () => {
  assert.equal(ownsResourceGroup({ workload: 'ai-capacity-planner', environment: 'cuplanner' }, 'cuplanner'), true);
  assert.equal(ownsResourceGroup({ workload: 'ai-capacity-planner', environment: 'other' }, 'cuplanner'), false);
  assert.equal(ownsResourceGroup({ workload: 'other', environment: 'cuplanner' }, 'cuplanner'), false);
  assert.equal(ownsResourceGroup(undefined, 'cuplanner'), false);
  assert.deepEqual(lookUpResourceGroup(() => ({ status: 0, stdout: JSON.stringify({ tags: { a: 'b' } }) }), 'rg', SUB), { exists: true, tags: { a: 'b' } });
  assert.deepEqual(lookUpResourceGroup(() => ({ status: 0, stdout: '{}' }), 'rg', SUB), { exists: true, tags: {} });
  assert.deepEqual(lookUpResourceGroup(() => ({ status: 3, stderr: "WARNING x\nERROR: Resource group 'rg' could not be found." }), 'rg', SUB), { exists: false });
  assert.deepEqual(lookUpResourceGroup(() => ({ status: 1, stderr: 'AuthorizationFailed: nope' }), 'rg', SUB), { error: 'AuthorizationFailed: nope' });
});

const usage = (limit, used, name = `OpenAI.GlobalStandard.${DEFAULT_MODEL}`) => [{ name: { value: name }, limit, currentValue: used }];
const quota = (usages, extra = {}) => quotaCheck(usages, { model: DEFAULT_MODEL, capacity: String(DEFAULT_CAPACITY), location: 'swedencentral', ...extra });
// The usage of a region that has `free` thousand tokens per minute left of 2000.
const left = (free) => usage(2000, 2000 - free);

test('quota: enough is ok, a default that does not fit is lowered when the app still works, and a capacity that was asked for is never changed', () => {
  assert.equal(quota(left(1000)).status, 'ok');
  assert.equal(quota(left(1000)).capacity, undefined);
  const lowered = quota(left(300), { adjustable: true });
  assert.equal(lowered.status, 'warn');
  assert.equal(lowered.capacity, 300, 'what is free is what is deployed');
  assert.equal(quota(left(300)).status, 'fail', 'a capacity that was asked for is not lowered');
  assert.match(quota(left(300)).fix, /^Use --model-capacity 300 \(or less\)\. /);
  assert.match(quota(left(0)).fix, /^Quota is held per region: az cognitiveservices usage list --location <region> -o table shows what another region has\. Or ask for more quota in the Azure portal \(Quotas\)\.$/);
  assert.doesNotMatch(quota(left(0)).fix, /another --location/, 'no other region is suggested when none was looked at');
  const tooLittle = quota(left(150), { adjustable: true });
  assert.equal(tooLittle.status, 'fail');
  assert.match(tooLittle.fix, new RegExp(`at least ${MIN_CAPACITY}.*--model-capacity 150`, 's'));
  assert.equal(quota(left(2000), { capacity: '50' }).status, 'warn', 'a request below the minimum is allowed with a warning');
  assert.equal(quota([], {}).status, 'warn', 'a model that is not listed is a warning: the deployment says');
  assert.match(quota([]).detail, new RegExp(`no GlobalStandard quota is listed for ${DEFAULT_MODEL.replace(/\./g, '\\.')} in swedencentral`));
});

test('quota: the capacity the deployment already holds counts as free, and a rerun that was not asked for another keeps it', () => {
  const held = quota(usage(2000, 1550), { existing: 150 });
  assert.equal(held.status, 'ok', '1550 used includes the 150 of this deployment, so 600 are free for it');
  const rerun = quota(usage(2000, 1950), { adjustable: true, existing: 150 });
  assert.equal(rerun.status, 'ok');
  assert.equal(rerun.capacity, 150);
  assert.match(rerun.detail, /already in place with 150/);
});

test('the model deployment of the environment is found in Azure by its name and model, so a rerun from another machine does not take it for new', () => {
  const list = [{ name: 'gpt-5.5', sku: { capacity: 150 }, properties: { model: { name: 'gpt-5.5' } } }, { name: 'other', sku: { capacity: 10 }, properties: { model: { name: 'x' } } }];
  assert.deepEqual(findModelDeployment(list, { deployment: 'gpt-5.5', model: 'gpt-5.5' }), { name: 'gpt-5.5', capacity: 150 });
  assert.equal(findModelDeployment(list, { deployment: 'gpt-5.5', model: 'gpt-6' }), undefined, 'another model under the same name is not it');
  assert.equal(findModelDeployment(list, { deployment: 'missing', model: 'gpt-5.5' }), undefined);
  assert.equal(findModelDeployment('nope', { deployment: 'gpt-5.5', model: 'gpt-5.5' }), undefined);

  const calls = [];
  const run = (command, args) => {
    calls.push(args.join(' '));
    if (args.includes('list') && !args.includes('deployment')) return { status: 0, stdout: JSON.stringify([{ name: 'aif-one' }, { name: 'aif-two' }]) };
    return { status: 0, stdout: JSON.stringify(args.includes('aif-two') ? list : []) };
  };
  assert.deepEqual(lookUpModelDeployment(run, { subscription: SUB, resourceGroup: 'rg-x', deployment: 'gpt-5.5', model: 'gpt-5.5' }), { account: 'aif-two', name: 'gpt-5.5', capacity: 150 });
  assert.ok(calls.every((call) => call.includes('--resource-group rg-x')), 'only the group of the environment is looked in');
  assert.equal(lookUpModelDeployment(() => { throw new Error('az is gone'); }, { resourceGroup: 'rg-x', deployment: 'a', model: 'b' }), undefined, 'a call that fails is "not there"');
  assert.equal(lookUpModelDeployment(() => ({ status: 1 }), { resourceGroup: 'rg-x', foundryName: 'aif', deployment: 'a', model: 'b' }), undefined);
});

// ---------- the checks as a whole ----------
const routed = (table) => (command, args) => {
  const line = [command, ...args].join(' ');
  for (const [pattern, answer] of table) if (pattern.test(line)) return typeof answer === 'function' ? answer(line) : answer;
  return { status: 1, stderr: `unexpected call: ${line}` };
};
const ok = (value) => ({ status: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value) });
const account = { name: 'Subscription', id: SUB, tenantId: TENANT, state: 'Enabled', user: { name: 'someone@example.com', type: 'user' } };
const baseTable = () => [
  [/^az version/, ok({ 'azure-cli': '2.80.0' })],
  [/^az account show --subscription/, ok(account)],
  [/^az account show/, ok(account)],
  [/^az ad signed-in-user show/, ok('object-id\n')],
  [/^az cognitiveservices usage list/, ok(usage(2000, 1000))],
  [/^az cognitiveservices account/, ok([])],
  [/^azd version/, ok('azd version 1.37.3 (commit abc)')],
  // A first deployment: the resource group of the environment is not there yet.
  [/^az group show/, { status: 3, stderr: "ERROR: (ResourceGroupNotFound) Resource group 'rg-cuplanner-foundry' could not be found." }],
];
const fuamModel = { type: 'SemanticModel', displayName: 'FUAM_Core_SM', id: MODEL, hierarchy: { workspace: { id: WS, displayName: 'FUAM' } } };
// What Microsoft Graph answers about the policy of the tenant on registering applications: every user may, unless a test says otherwise.
const POLICY_CALL = /^az rest --method get --url https:\/\/graph\.microsoft\.com\/v1\.0\/policies\/authorizationPolicy --query defaultUserRolePermissions\.allowedToCreateApps -o tsv$/;
const allowedToRegister = [[POLICY_CALL, ok('true\n')]];
// The model the app may read in most tests: in a workspace of its own, on the capacity of the other tests.
const SALES = '77777777-7777-4777-8777-777777777777';
const SALES_WS = '88888888-8888-4888-8888-888888888888';
// What Fabric answers: the capacities, the workspaces (one, FUAM), the semantic models of that workspace and the catalog search, for the models that are given as catalog entries.
// The tenant settings are answered as to a Fabric administrator, with every setting as it should be (a test that needs another answer says so).
const settingsAsNeeded = (changes = {}) => TENANT_SETTINGS.map(({ name, kind }) => ({ settingName: name, title: name, enabled: changes[name] ?? kind === 'needed' }));
const fabricStub = ({ capacities = [capacity(CAP, 'Cap One')], models = [fuamModel], settings = settingsAsNeeded() } = {}) => async (method, route) => {
  if (route === '/admin/tenantsettings') return { status: 200, json: { value: settings } };
  if (route.startsWith('/capacities')) return { status: 200, json: { value: capacities } };
  if (route === '/catalog/search') return { status: 200, json: { value: models } };
  if (route === '/workspaces') return { status: 200, json: { value: [{ id: WS, displayName: 'FUAM' }] } };
  if (route === `/workspaces/${WS}/items?type=SemanticModel`) return { status: 200, json: { value: models.map(({ id, displayName, type }) => ({ id, displayName, type })) } };
  if (route === `/workspaces/${SALES_WS}`) return { status: 200, json: { displayName: 'Sales', capacityId: CAP } };
  if (route === `/workspaces/${SALES_WS}/items/${SALES}`) return { status: 200, json: { type: 'SemanticModel', displayName: 'Sales model' } };
  return { status: 404, json: {} };
};
// What Fabric IQ answers for an id: a semantic model in the Sales workspace.
const resolveSales = async (ids) => new Map(ids.map((id) => [id, { kind: 'found', itemType: 'SemanticModel', workspaceId: SALES_WS }]));
// What the Power BI API answers for FUAM's newest reading, 2 hours before NOW: no test reaches the network.
const NOW = Date.parse('2026-11-12T12:00:00Z');
const newestReading = (time) => async () => ({ status: 200, json: { results: [{ tables: [{ rows: [{ '[newest]': time }] }] }] } });
const freshFuam = newestReading('2026-11-12T10:00:00');
// What Azure answers about the permissions of the account that deploys: Owner unless a test gives other roles. Every other call goes to `handler`. No test reaches the network.
const OWNER = { actions: ['*'], notActions: [], dataActions: [], notDataActions: [] };
const armAnswering = (handler = async () => ({ status: 404, json: {} }), roles = [OWNER]) => async (method, url, body) => (
  /\/providers\/Microsoft\.Authorization\/permissions\?api-version=/.test(url) ? { status: 200, json: { value: roles } } : handler(method, url, body)
);
const checksOf = (options, { table = baseTable(), ...deps } = {}) => runPreflight(parseArgs(options), {
  run: routed(table), fabric: fabricStub(), token: () => 'a-token', pause: async () => {}, nodeVersion: '24.1.0', exists: () => true, resolveItems: resolveSales, executeQuery: freshFuam, now: NOW,
  arm: armAnswering(),
  // The folder of the project is not under test unless a test says so: where no shell runs the build, any folder is fine.
  platform: 'linux', ...deps,
});
// A run that names FUAM's workspace, unless the test names FUAM itself or goes without it: a run that does not name it fails its check (the tests of that are below).
const namesFuam = (args) => (args.some((arg) => arg === '--skip-fuam' || arg.startsWith('--fuam-')) ? args : ['--fuam-workspace', 'FUAM', ...args]);
// And the model the app may read, unless the test chooses.
const namesModels = (args) => (args.some((arg) => arg === '--allowed-models' || arg === '--allow-all-models') ? args : ['--allowed-models', SALES, ...args]);
const preflight = (args, deps) => checksOf(['--subscription', SUB, ...namesFuam(namesModels(args))], deps);
const statusOf = (result) => Object.fromEntries(result.checks.map((entry) => [entry.id, entry.status]));

test('everything in place: every check is ok and the run may go on', async () => {
  const result = await preflight([]);
  assert.equal(result.ok, true);
  assert.deepEqual(statusOf(result), { node: 'ok', az: 'ok', login: 'ok', subscription: 'ok', entra: 'ok', 'azure-rights': 'ok', quota: 'ok', azd: 'ok', fabric: 'ok', 'tenant-settings': 'ok', rayfin: 'ok', fuam: 'ok', 'allowed-model-1': 'ok', 'fuam-data-1': 'ok' });
  assert.match(result.checks.find((entry) => entry.id === 'fuam').detail, /FUAM_Core_SM in "FUAM" will be connected/);
  assert.equal(result.checks.find((entry) => entry.id === 'allowed-model-1').detail, `"Sales model" (${SALES}) in the workspace "Sales", on the capacity Cap One (F8, Active)`);
  assert.match(formatChecks(result.checks), /Ready to deploy\./);
  assert.match(formatChecks(result.checks), /read access to FUAM's core semantic model/);
  assert.doesNotMatch(formatChecks(result.checks, { skipFuam: true }), /read access to FUAM/, 'a deployment without FUAM does not ask people to read it');
  assert.match(formatChecks(result.checks, { skipFuam: true }), /each person who uses the app needs read access to the models they plan, and the account that owns the app/);
});

test('the quota that is free lowers the default capacity, and the check says what will be deployed', async () => {
  const result = await preflight([], { table: [[/^az cognitiveservices usage list/, ok(usage(2000, 1700))], ...baseTable()] });
  const quotaCheckResult = result.checks.find((entry) => entry.id === 'quota');
  assert.equal(quotaCheckResult.status, 'warn');
  assert.equal(quotaCheckResult.capacity, 300);
  assert.equal(result.ok, true);
  assert.match(formatChecks(result.checks), /Ready to deploy \(1 warning\)\./);
});

test('what is missing is reported with how to fix it, and a problem stops the run', async () => {
  const paused = await preflight(['--capacity-name', 'Cap One'], { fabric: fabricStub({ capacities: [capacity(CAP, 'Cap One', 'Inactive')] }) });
  assert.equal(paused.ok, false);
  const fabricCheck = paused.checks.find((entry) => entry.id === 'fabric');
  assert.equal(fabricCheck.status, 'fail');
  assert.match(fabricCheck.detail, /Cap One is Inactive\. Resume it/);
  assert.match(formatChecks(paused.checks), /1 problem to fix before deploying\./);

  const noFuam = await preflight([], { fabric: fabricStub({ models: [] }) });
  assert.equal(statusOf(noFuam).fuam, 'fail');
  assert.match(noFuam.checks.find((entry) => entry.id === 'fuam').detail, /The workspace "FUAM" has no semantic model called "FUAM_Core_SM"/);
  assert.match(noFuam.checks.find((entry) => entry.id === 'fuam').fix, /Check --fuam-workspace and --fuam-model.*deploy FUAM first.*--skip-fuam/s);
  assert.equal(statusOf(await preflight(['--skip-fuam'], { fabric: fabricStub({ models: [] }) })).fuam, 'warn', 'a deployment without FUAM is allowed, with a warning');

  const oldAzd = await preflight([], { table: [[/^azd version/, ok('azd version 1.30.0')], ...baseTable()] });
  assert.equal(statusOf(oldAzd).azd, 'fail');
  assert.equal(statusOf(await preflight(['--skip-agents'], { table: [[/^azd version/, { status: 1 }], ...baseTable()] })).azd, undefined, 'azd is not needed when the agent is skipped');

  const oldNode = await preflight([], { nodeVersion: '18.19.0' });
  assert.equal(statusOf(oldNode).node, 'fail');
  assert.equal(statusOf(await preflight([], { nodeVersion: '26.0.0' })).node, 'warn');
});

test('a deployer who is not an owner is told every right that the Azure deployment lacks, all at once, before anything is created, and the other checks still run', async () => {
  const CONTRIBUTOR = { actions: ['*'], notActions: ['Microsoft.Authorization/*/Write', 'Microsoft.Authorization/*/Delete', 'Microsoft.Authorization/elevateAccess/Action'], dataActions: [], notDataActions: [] };
  const ACCESS_ADMINISTRATOR = { actions: ['*/read', 'Microsoft.Authorization/*', 'Microsoft.Support/*'], notActions: [], dataActions: [], notDataActions: [] };
  const READER = { actions: ['*/read'], notActions: [], dataActions: [], notDataActions: [] };

  const contributor = await preflight([], { arm: armAnswering(undefined, [CONTRIBUTOR]) });
  const rights = contributor.checks.find((entry) => entry.id === 'azure-rights');
  assert.equal(rights.status, 'fail');
  assert.equal(contributor.ok, false, 'the run stops before step 1 creates anything');
  assert.equal(rights.detail, 'Your account cannot assign roles on this subscription (Microsoft.Authorization/roleAssignments/write): ask for Owner, or Contributor and User Access Administrator');
  assert.ok(['quota', 'azd', 'fabric', 'fuam', 'allowed-model-1'].every((id) => contributor.checks.some((entry) => entry.id === id)), 'what else is wrong is still found in the same run');
  assert.match(formatChecks(contributor.checks), /\[FAIL\] Azure rights +Your account cannot assign roles on this subscription[^\n]*\n +-> Ask the owner of the subscription for the rights above, then run again\./);
  assert.match(formatChecks(contributor.checks), /1 problem to fix before deploying\./);

  assert.equal(statusOf(await preflight([], { arm: armAnswering(undefined, [CONTRIBUTOR, ACCESS_ADMINISTRATOR]) }))['azure-rights'], 'ok', 'Contributor and User Access Administrator');
  assert.equal(statusOf(await preflight([], { arm: armAnswering(undefined, [OWNER]) }))['azure-rights'], 'ok', 'Owner');

  // Several lacks and another failure of a different kind: each is named, in one run, and the multi-line answer stays under its label.
  const reader = await preflight(['--capacity-name', 'Nope'], { arm: armAnswering(undefined, [READER]) });
  assert.equal(statusOf(reader)['azure-rights'], 'fail');
  assert.equal(statusOf(reader).fabric, 'fail');
  assert.equal(reader.checks.find((entry) => entry.id === 'azure-rights').detail.split('\n').length, 6);
  assert.match(formatChecks(reader.checks), /\[FAIL\] Azure rights +Your account cannot start a deployment on this subscription[^\n]*\n {19,}Your account cannot create the resource group \(/);
  assert.match(formatChecks(reader.checks), /2 problems to fix before deploying\./);
});

test('the permissions are read from the subscription of the run, and from the resource group too when it exists, whichever way its name was chosen', async () => {
  const urls = [];
  const arm = armAnswering(async () => ({ status: 404, json: {} }));
  const recording = async (method, url, body) => { urls.push(url); return arm(method, url, body); };
  const base = `https://management.azure.com/subscriptions/${SUB}`;
  const tail = '/providers/Microsoft.Authorization/permissions?api-version=2022-04-01';

  await preflight([], { arm: recording });
  assert.deepEqual(urls, [`${base}${tail}`], 'the group of the environment does not exist yet: only the subscription');
  urls.length = 0;
  await preflight([], { arm: recording, table: [[/^az group show --name rg-cuplanner-foundry /, ok({ tags: {} })], ...baseTable()] });
  assert.deepEqual(urls, [`${base}${tail}`, `${base}/resourceGroups/rg-cuplanner-foundry${tail}`], 'the group of the environment exists: its roles count too');
  urls.length = 0;
  await preflight(['--resource-group', 'rg-team'], { arm: recording, table: [[/^az group show --name rg-team /, ok({ tags: {} })], ...baseTable()] });
  assert.deepEqual(urls, [`${base}${tail}`, `${base}/resourceGroups/rg-team${tail}`], 'a group that was named');
  urls.length = 0;
  await preflight([], { arm: recording, state: { azure: { resourceGroupName: 'rg-recorded' } }, table: [[/^az group show --name rg-recorded /, ok({ tags: {} })], ...baseTable()] });
  assert.deepEqual(urls, [`${base}${tail}`, `${base}/resourceGroups/rg-recorded${tail}`], 'the group that step 1 recorded');
  urls.length = 0;
  const stepTwoOnly = await preflight(['--skip-azure'], { arm: recording });
  assert.deepEqual(urls, [], 'step 2 creates nothing in Azure: nothing is read');
  assert.equal(statusOf(stepTwoOnly)['azure-rights'], undefined);
});

test('a permission call that Azure refuses is a warning that says the run finds the rights itself, and a preview only warns about what it would not need', async () => {
  const refused = await preflight([], { arm: armAnswering(async () => ({ status: 403, json: {} }), []) });
  const normal = await preflight([], { arm: async () => ({ status: 403, json: { error: { code: 'AuthorizationFailed' } } }) });
  assert.equal(statusOf(normal)['azure-rights'], 'warn');
  assert.equal(normal.ok, true, 'a call that cannot be made does not stop the run');
  assert.equal(normal.checks.find((entry) => entry.id === 'azure-rights').detail, 'your permissions on the subscription could not be read (HTTP 403): the rights the deployment needs are then found by the deployment itself, which stops at the first one that is missing');
  assert.equal(statusOf(await preflight([], { arm: async () => { throw new Error('az account get-access-token failed'); } }))['azure-rights'], 'warn');
  assert.equal(statusOf(refused)['azure-rights'], 'fail', 'an answer that lists no role is not a refusal: the account has no right here');

  const none = { actions: ['*/read'], notActions: [], dataActions: [], notDataActions: [] };
  const preview = await preflight(['--what-if'], { arm: armAnswering(undefined, [none]) });
  assert.equal(statusOf(preview)['azure-rights'], 'warn');
  assert.equal(preview.ok, true, 'a preview creates nothing, so it is not stopped');
  assert.match(preview.checks.find((entry) => entry.id === 'azure-rights').detail, /^the preview runs the same permission check as the deployment, and may stop at the rights below:\n/);
});

test('a resource group that cannot be looked up keeps its roles in play: the rights are not judged from the subscription alone, and a lookup that blows up is not a failure of the check', async () => {
  const CONTRIBUTOR = { actions: ['*'], notActions: ['Microsoft.Authorization/*/Write'], dataActions: [], notDataActions: [] };
  const ACCESS_ADMINISTRATOR = { actions: ['*/read', 'Microsoft.Authorization/*'], notActions: [], dataActions: [], notDataActions: [] };
  const GROUP = `https://management.azure.com/subscriptions/${SUB}/resourceGroups/rg-cuplanner-foundry/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`;
  const roles = (onGroup) => async (method, url) => (url === GROUP ? onGroup : { status: 200, json: { value: [CONTRIBUTOR] } });
  const lookups = {
    'a throttled lookup': [/^az group show/, { status: 1, stderr: 'ERROR: (TooManyRequests) Too many requests' }],
    'a lookup that throws': [/^az group show/, () => { throw new Error('spawn EPERM'); }],
    'a lookup that answers nothing readable': [/^az group show/, { status: 0, stdout: 'not json' }],
  };
  for (const [what, lookup] of Object.entries(lookups)) {
    const table = [lookup, ...baseTable()];
    const completed = await preflight([], { table, arm: roles({ status: 200, json: { value: [CONTRIBUTOR, ACCESS_ADMINISTRATOR] } }) });
    assert.equal(statusOf(completed)['azure-rights'], 'ok', `${what}: the roles of the group complete what the subscription gives`);
    const refused = await preflight([], { table, arm: roles({ status: 403, json: {} }) });
    assert.equal(statusOf(refused)['azure-rights'], 'warn', `${what}: roles that cannot be read are undecided, not missing`);
    assert.match(refused.checks.find((entry) => entry.id === 'azure-rights').detail, /^your permissions on the resource group rg-cuplanner-foundry could not be read \(HTTP 403\)/);
    assert.equal(refused.ok, true, what);
  }
  const absent = await preflight([], { arm: roles({ status: 403, json: {} }) });
  assert.equal(statusOf(absent)['azure-rights'], 'fail', 'a group that is not there has no roles of its own: the subscription alone decides');
});

test('without --subscription the permissions are read for the default subscription of the Azure CLI, which the preflight says it is using', async () => {
  const urls = [];
  const result = await checksOf(['--fuam-workspace', 'FUAM', '--allowed-models', SALES], { arm: async (method, url) => { urls.push(url); return { status: 200, json: { value: [OWNER] } }; } });
  assert.deepEqual(urls, [`https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`]);
  assert.equal(statusOf(result)['azure-rights'], 'ok');
  assert.equal(statusOf(result).subscription, 'warn', 'none given: the default is used, and said');
});

test('a sign-in as a service principal is judged by its roles like a person\'s', async () => {
  const principal = { ...account, user: { name: '99999999-9999-4999-8999-999999999999', type: 'servicePrincipal' } };
  const READER = { actions: ['*/read'], notActions: [], dataActions: [], notDataActions: [] };
  const table = [[/^az ad sp show/, ok('object-id\n')], [/^az account show/, ok(principal)], ...baseTable()];
  assert.equal(statusOf(await preflight([], { table, arm: armAnswering(undefined, [OWNER]) }))['azure-rights'], 'ok');
  assert.equal(statusOf(await preflight([], { table, arm: armAnswering(undefined, [READER]) }))['azure-rights'], 'fail');
});

test('the details of a check that has several lines stay under their label', () => {
  const lines = formatChecks([
    { id: 'a', label: 'Azure rights', status: 'fail', detail: 'one\ntwo', fix: 'mend it\nthen this' },
    { id: 'b', label: 'Node.js', status: 'ok', detail: 'v24' },
  ]).split('\n');
  assert.deepEqual(lines.slice(0, 4), ['  [FAIL] Azure rights  one', `${' '.repeat(2 + 6 + 1 + 'Azure rights'.length + 2)}two`, '         -> mend it', '            then this']);
  assert.equal(lines[4], '  [ ok ] Node.js       v24');
});

test('a sign-in that cannot be used stops the checks at once, before any call would be made to another tenant', async () => {
  const noAz = await preflight([], { table: [[/^az version/, { status: 1, stderr: 'not found' }]] });
  assert.deepEqual(noAz.checks.map((entry) => entry.id), ['node', 'az']);
  assert.equal(noAz.ok, false);
  const signedOut = await preflight([], { table: [[/^az account show/, { status: 1, stderr: 'Please run az login' }], ...baseTable()] });
  assert.deepEqual(signedOut.checks.map((entry) => entry.id), ['node', 'az', 'login']);
  const elsewhere = await preflight([], { table: [[/^az account show --subscription/, ok({ ...account, tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })], ...baseTable()] });
  assert.equal(elsewhere.ok, false);
  assert.match(elsewhere.checks.at(-1).detail, /is in the tenant bbbbbbbb.*default subscription of the Azure CLI/);
  assert.match(elsewhere.checks.at(-1).fix, /az account set --subscription/);
  assert.equal(elsewhere.checks.some((entry) => entry.id === 'fabric'), false, 'nothing about Fabric is checked against the wrong tenant');
  const disabled = await preflight([], { table: [[/^az account show --subscription/, ok({ ...account, state: 'Disabled' })], ...baseTable()] });
  assert.match(disabled.checks.find((entry) => entry.id === 'subscription').detail, /is Disabled/);
});

test('a resource group and a Foundry name that were chosen are checked, and only those', async () => {
  const mine = { tags: { workload: 'ai-capacity-planner', environment: 'cuplanner' } };
  const foreign = { tags: { workload: 'something' } };
  const group = (answer) => [/^az group show/, answer];
  const free = { arm: armAnswering(async () => ({ status: 200, json: { isSubdomainAvailable: true } })) };
  assert.equal(statusOf(await preflight(['--resource-group', 'rg-x'], { table: [group(ok(mine)), ...baseTable()] })).group, 'ok');
  assert.equal(statusOf(await preflight(['--resource-group', 'rg-x'], { table: [group(ok(foreign)), ...baseTable()] })).group, 'fail');
  assert.equal(statusOf(await preflight(['--resource-group', 'rg-x'], { table: [group({ status: 3, stderr: 'ResourceGroupNotFound' }), ...baseTable()] })).group, 'ok');
  assert.equal(statusOf(await preflight(['--resource-group', 'rg-x'], { table: [group({ status: 1, stderr: 'AuthorizationFailed' }), ...baseTable()] })).group, 'fail');
  assert.equal(statusOf(await preflight([])).group, undefined, 'the default group is made from the environment: nothing is looked up');
  assert.equal(statusOf(await preflight(['--foundry-name', 'aif-x'], free))['foundry-name'], 'ok');
  const taken = { arm: armAnswering(async () => ({ status: 200, json: { isSubdomainAvailable: false, reason: 'AlreadyExists' } })) };
  assert.equal(statusOf(await preflight(['--foundry-name', 'aif-x'], { ...taken, table: [[/^az cognitiveservices account show/, { status: 1 }], ...baseTable()] }))['foundry-name'], 'fail');
  assert.equal(statusOf(await preflight(['--foundry-name', 'aif-x'], { arm: armAnswering(async () => ({ status: 403, json: {} })) }))['foundry-name'], 'warn');
  assert.equal(statusOf(await preflight(['--foundry-name', 'aif-x'], { arm: armAnswering(async () => { throw new Error('no network'); }) }))['foundry-name'], 'warn');

  // The name is asked about with a request of its own (the body is JSON text, not an argument of az: a shell would have read it), and never through az rest.
  const sent = [];
  await preflight(['--foundry-name', 'aif-x'], { arm: armAnswering(async (method, url, body) => { sent.push({ method, url, body }); return { status: 200, json: { isSubdomainAvailable: true } }; }), run: routed([[/^az rest/, () => { throw new Error('az rest must not be used'); }], ...baseTable()]) });
  assert.deepEqual(sent, [{
    method: 'POST', url: `https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.CognitiveServices/checkDomainAvailability?api-version=2023-05-01`,
    body: { subdomainName: 'aif-x', type: 'Microsoft.CognitiveServices/accounts' },
  }]);
});

test('a rerun that has the model deployment in its record, or finds it in Azure, is not asked for new quota', async () => {
  const recorded = await runPreflight(parseArgs(['--subscription', SUB]), {
    run: routed([[/^az cognitiveservices usage list/, () => { throw new Error('the usage is not read for a deployed environment'); }], ...baseTable()]), fabric: fabricStub(), token: () => 't', pause: async () => {}, nodeVersion: '24.0.0', exists: () => true, platform: 'linux',
    arm: armAnswering(),
    state: { azure: { modelDeploymentName: DEFAULT_MODEL, modelCapacity: 150, resourceGroupName: 'rg-cuplanner-foundry' } },
  });
  assert.match(recorded.checks.find((entry) => entry.id === 'quota').detail, /already deployed/);
  const inAzure = await preflight([], { table: [
    [/^az cognitiveservices usage list/, ok(usage(2000, 1950))],
    [/^az cognitiveservices account list/, ok([{ name: 'aif-one' }])],
    [/^az cognitiveservices account deployment list/, ok([{ name: DEFAULT_MODEL, sku: { capacity: 150 }, properties: { model: { name: DEFAULT_MODEL } } }])],
    ...baseTable(),
  ] });
  const found = inAzure.checks.find((entry) => entry.id === 'quota');
  assert.equal(found.status, 'ok');
  assert.equal(found.capacity, 150, 'the deployment keeps what it holds');
});

test('a workspace that was named is checked for access and for a capacity that runs', async () => {
  const request = (workspace, capacities = [capacity(CAP, 'Cap One')]) => async (method, route) => {
    if (route === `/workspaces/${WS}`) return workspace;
    if (route.startsWith('/capacities')) return { status: 200, json: { value: capacities } };
    if (route === '/catalog/search') return { status: 200, json: { value: [fuamModel] } };
    return { status: 404, json: {} };
  };
  const good = await preflight(['--workspace-id', WS], { fabric: request({ status: 200, json: { displayName: 'Mine', capacityId: CAP } }) });
  assert.match(good.checks.find((entry) => entry.id === 'fabric').detail, /"Mine" on Cap One \(F8\)/);
  assert.equal(statusOf(await preflight(['--workspace-id', WS], { fabric: request({ status: 403, json: {} }) })).fabric, 'fail');
  assert.equal(statusOf(await preflight(['--workspace-id', WS], { fabric: request({ status: 200, json: { displayName: 'Mine' } }) })).fabric, 'fail', 'a workspace with no capacity cannot host the app');
  const stopped = await preflight(['--workspace-id', WS], { fabric: request({ status: 200, json: { displayName: 'Mine', capacityId: CAP } }, [capacity(CAP, 'Cap One', 'Inactive')]) });
  assert.match(stopped.checks.find((entry) => entry.id === 'fabric').detail, /which is Inactive/);
  assert.equal(statusOf(await preflight(['--capacity-id', CAP])).fabric, 'ok');
  assert.equal(statusOf(await preflight(['--capacity-id', WS])).fabric, 'fail');
});

test('the right to create the app registration of the accelerator reader is read from the policy of the tenant when Microsoft Graph lets this account, and otherwise it is said to be found by step 2, with the role and the setting that give it', async () => {
  const uri = ['--capacity-events-uri', 'https://abc.z1.kusto.fabric.microsoft.com'];
  const listed = [/^az ad app list/, ok('')];
  const entra = async (policy) => (await preflight(uri, { table: [listed, ...(policy ? [[POLICY_CALL, policy]] : []), ...baseTable()] })).checks.find((entry) => entry.id === 'entra-apps');

  const allowed = await entra(ok('true\n'));
  assert.equal(allowed.status, 'ok');
  assert.equal(allowed.detail, 'can read app registrations, and the tenant lets users register applications (the deployment creates one for the reader of the Capacity Events accelerator)');

  const refused = await entra(ok('false\n'));
  assert.equal(refused.status, 'warn');
  assert.equal(refused.detail, 'can read app registrations, but the tenant does not let every user register applications: this account needs an Entra role that can (Application Developer, Application Administrator or Cloud Application Administrator), which this does not look at');
  assert.match(refused.fix, /^Ask a tenant administrator for the Application Developer role \(Microsoft Entra, Roles and administrators\), or to turn on "Users can register applications" \(Microsoft Entra, User settings\); or leave --capacity-events-uri out\.$/);

  for (const policy of [undefined, { status: 1, stderr: 'Insufficient privileges to complete the operation' }, ok('')]) {
    const unknown = await entra(policy);
    assert.equal(unknown.status, 'warn', JSON.stringify(policy));
    assert.equal(unknown.detail, 'can read app registrations; whether this account may create one could not be told (the policy of the tenant is not readable with this sign-in): step 2 finds out when it creates the app registration, and stops there if the account may not');
    assert.match(unknown.fix, /^It needs "Users can register applications" to be on \(Microsoft Entra, User settings\) or the Application Developer role, which a tenant administrator gives; or leave --capacity-events-uri out\.$/);
  }
  const overall = await preflight(uri, { table: [listed, [POLICY_CALL, { status: 1, stderr: 'Forbidden' }], ...baseTable()] });
  assert.equal(overall.ok, true, 'a right that cannot be read does not stop the run');
  assert.match(formatChecks(overall.checks), /Ready to deploy \(1 warning\)\./);
  const noList = await preflight(uri, { table: [[/^az ad app list/, { status: 1, stderr: 'Insufficient privileges' }], [POLICY_CALL, () => { throw new Error('the policy is only read when the list could be read'); }], ...baseTable()] });
  assert.equal(statusOf(noList)['entra-apps'], 'fail');
});

test('a sign-in that cannot give a token for the KQL database, such as the one of Azure Cloud Shell, stops a run that connects the accelerator before anything is created, and says what to do', async () => {
  const uri = ['--capacity-events-uri', 'https://abc.z1.kusto.fabric.microsoft.com'];
  const table = [[/^az ad app list/, ok('')], ...allowedToRegister, ...baseTable()];
  const cloudShell = (resource) => {
    if (/kusto/.test(resource)) throw new Error('az account get-access-token --resource https://kusto.kusto.windows.net failed (exit 1).\nERROR: Audience https://kusto.kusto.windows.net is not a supported MSI token audience.\nRun the command below to authenticate interactively.');
    return 'a-token';
  };
  const refused = await preflight(uri, { table, token: cloudShell });
  const check = refused.checks.find((entry) => entry.id === 'kusto-token');
  assert.equal(check.status, 'fail');
  assert.equal(refused.ok, false, 'nothing is created when the reader of the accelerator cannot be connected at the end');
  assert.equal(check.detail, 'the Azure CLI cannot give this sign-in a token for the KQL database of the accelerator (ERROR: Audience https://kusto.kusto.windows.net is not a supported MSI token audience.)');
  assert.match(check.fix, /Azure Cloud Shell/);
  assert.match(check.fix, /az logout/);
  assert.match(check.fix, /az login --scope "https:\/\/kusto\.kusto\.windows\.net\/\.default"/);
  assert.match(check.fix, /leave --capacity-events-uri out/);
  const given = await preflight(uri, { table, token: () => 'a-token' });
  assert.equal(statusOf(given)['kusto-token'], 'ok');
  assert.equal(given.ok, true);
  assert.equal(statusOf(await preflight([]))['kusto-token'], undefined, 'nothing is asked without the accelerator');
  const asked = [];
  await preflight(uri, { table, token: (resource) => { asked.push(resource); return 'a-token'; } });
  assert.ok(asked.includes('https://kusto.kusto.windows.net'), 'the token of the KQL service is the one asked for');
});

test('FUAM named by its ids is checked as it is named, and the Capacity Events reader needs the right to read app registrations', async () => {
  const request = async (method, route) => {
    if (route.startsWith('/capacities')) return { status: 200, json: { value: [capacity(CAP, 'Cap One')] } };
    if (route === `/workspaces/${WS}`) return { status: 200, json: { displayName: 'FUAM' } };
    if (route === `/workspaces/${WS}/items/${MODEL}`) return { status: 200, json: { type: 'SemanticModel', displayName: 'My FUAM' } };
    return { status: 404, json: {} };
  };
  const named = await preflight(['--fuam-workspace', WS, '--fuam-model', MODEL], { fabric: request });
  assert.match(named.checks.find((entry) => entry.id === 'fuam').detail, /My FUAM in "FUAM" will be connected/);
  const missing = await preflight(['--fuam-workspace', MODEL, '--fuam-model', MODEL], { fabric: request });
  assert.equal(statusOf(missing).fuam, 'fail');
  assert.match(missing.checks.find((entry) => entry.id === 'fuam').detail, /is not available to this account \(HTTP 404\)/);

  const uri = ['--capacity-events-uri', 'https://abc.z1.kusto.fabric.microsoft.com'];
  assert.equal(statusOf(await preflight(uri, { table: [[/^az ad app list/, ok('')], ...allowedToRegister, ...baseTable()] }))['entra-apps'], 'ok');
  assert.equal(statusOf(await preflight(uri, { table: [[/^az ad app list/, { status: 1, stderr: 'Insufficient privileges' }], ...baseTable()] }))['entra-apps'], 'fail');
  assert.equal(statusOf(await preflight([])) ['entra-apps'], undefined, 'no app registration is needed without the accelerator');
  // The accelerator only receives the operation events of capacities in the region of its own workspace: said when it is connected, for the capacities the allowed models run on.
  const region = (await preflight(uri, { table: [[/^az ad app list/, ok('')], ...allowedToRegister, ...baseTable()] })).checks.find((entry) => entry.id === 'capacity-events-region');
  assert.equal(region.status, 'ok');
  assert.match(region.detail, /^the capacities the app serves are in West Europe: the workspace of the accelerator has to be on a capacity in the same region$/);
  assert.equal(statusOf(await preflight([])) ['capacity-events-region'], undefined, 'nothing is said without the accelerator');
});

test('with the accelerator connected, capacities of the app in two regions are a warning: one accelerator serves one region', async () => {
  const SECOND = 'cccccccc-3333-4333-8333-333333333333';
  const SECOND_MODEL = 'dddddddd-6666-4666-8666-666666666666';
  const second = { ...capacity(SECOND, 'Cap France', 'Active', 'F8'), region: 'France Central' };
  const items = new Map([[SALES, SALES_WS], [SECOND_MODEL, 'ffffffff-7777-4777-8777-777777777777']]);
  const result = await preflight(['--allowed-models', `${SALES},${SECOND_MODEL}`, '--capacity-name', 'Cap One', '--capacity-events-uri', 'https://abc.z1.kusto.fabric.microsoft.com'], {
    table: [[/^az ad app list/, ok('')], ...allowedToRegister, ...baseTable()],
    resolveItems: async (ids) => new Map(ids.map((id) => [id, { kind: 'found', itemType: 'SemanticModel', workspaceId: items.get(id) }])),
    fabric: async (method, route) => {
      if (route === '/workspaces/ffffffff-7777-4777-8777-777777777777') return { status: 200, json: { displayName: 'France', capacityId: SECOND } };
      if (route === `/workspaces/ffffffff-7777-4777-8777-777777777777/items/${SECOND_MODEL}`) return { status: 200, json: { type: 'SemanticModel', displayName: 'France model' } };
      return fabricStub({ capacities: [capacity(CAP, 'Cap One', 'Active'), second] })(method, route);
    },
  });
  const region = result.checks.find((entry) => entry.id === 'capacity-events-region');
  assert.equal(region.status, 'warn');
  assert.match(region.detail, /^the capacities the app serves are in 2 regions: Cap One \(West Europe\), Cap France \(France Central\)$/);
  assert.match(region.fix, /Cross-region is not supported for Microsoft\.Fabric\.CapacityOperationEvents/);
  assert.equal(result.ok, true, 'a warning, never a failure: the deployment does not depend on the events');
});

test('a run that does not name FUAM fails its check and says where FUAM is readable, and picks nothing; a run that names it searches nothing', async () => {
  const unnamed = await checksOf(['--subscription', SUB]);
  const check = unnamed.checks.find((entry) => entry.id === 'fuam');
  assert.equal(check.status, 'fail');
  assert.equal(unnamed.ok, false, 'the run may not go on');
  assert.match(check.detail, /the workspace of FUAM is not given.*does not look for FUAM by itself/);
  assert.match(check.fix, /^FUAM_Core_SM is readable with this account in the workspace "FUAM"\. Give the workspace of FUAM with --fuam-workspace <name or id> \(and its core model with --fuam-model when it is not called FUAM_Core_SM\).*--skip-fuam\.$/);
  assert.match(formatChecks(unnamed.checks), /\[FAIL\] FUAM +the workspace of FUAM is not given[^\n]*\n +-> FUAM_Core_SM is readable/);

  const none = await checksOf(['--subscription', SUB], { fabric: fabricStub({ models: [] }) });
  assert.match(none.checks.find((entry) => entry.id === 'fuam').fix, /^No semantic model called FUAM_Core_SM is readable with this account: FUAM has to be deployed in the tenant first/);
  const unsearchable = async (method, route, body) => (route === '/catalog/search' ? { status: 500, json: {} } : fabricStub()(method, route, body));
  const blind = await checksOf(['--subscription', SUB], { fabric: unsearchable });
  assert.equal(statusOf(blind).fuam, 'fail');
  assert.match(blind.checks.find((entry) => entry.id === 'fuam').fix, /^Where FUAM can be read could not be looked up here/);
  assert.doesNotMatch(blind.checks.find((entry) => entry.id === 'fuam').fix, /No semantic model/, 'a search that failed does not say that there is no FUAM');

  const asked = [];
  const spy = async (method, route, body) => { asked.push(route); return fabricStub()(method, route, body); };
  assert.equal(statusOf(await checksOf(['--subscription', SUB, '--fuam-workspace', 'FUAM'], { fabric: spy })).fuam, 'ok');
  assert.ok(!asked.includes('/catalog/search'), 'the catalog is searched only to tell a run that did not name FUAM where it is');
  asked.length = 0;
  assert.equal(statusOf(await checksOf(['--subscription', SUB, '--skip-fuam'], { fabric: spy })).fuam, 'warn');
  assert.ok(!asked.some((route) => route === '/catalog/search' || route === '/workspaces' || route.includes('SemanticModel')), 'a run that goes without FUAM asks nothing about it');

  const another = await preflight(['--fuam-workspace', ' fuam ', '--fuam-model', 'fuam_core_sm']);
  assert.match(another.checks.find((entry) => entry.id === 'fuam').detail, /FUAM_Core_SM in "FUAM" will be connected/, 'names are matched whatever their letter case');
});

test('a what-if checks Azure only, and each step checks what it needs', async () => {
  const whatIf = await preflight(['--what-if']);
  assert.deepEqual(Object.keys(statusOf(whatIf)), ['node', 'az', 'login', 'subscription', 'azure-rights', 'quota'], 'no Entra, azd, Fabric or FUAM check for a preview: only what the account may do in Azure, and the quota');
  const stepTwo = await runPreflight({ ...parseArgs(['--subscription', SUB, '--fuam-workspace', 'FUAM', '--allowed-models', SALES]), skipAzure: true, skipAgents: true }, {
    run: routed(baseTable()), fabric: fabricStub(), token: () => 't', pause: async () => {}, nodeVersion: '24.0.0', exists: () => false, resolveItems: resolveSales, executeQuery: freshFuam, now: NOW, platform: 'linux',
  });
  assert.deepEqual(Object.keys(statusOf(stepTwo)), ['node', 'az', 'login', 'subscription', 'fabric', 'tenant-settings', 'rayfin', 'fuam', 'allowed-model-1', 'fuam-data-1']);
  assert.match(stepTwo.checks.find((entry) => entry.id === 'rayfin').detail, /will be installed/);
  const stepOne = await preflight(['--skip-rayfin']);
  assert.deepEqual(Object.keys(statusOf(stepOne)), ['node', 'az', 'login', 'subscription', 'entra', 'azure-rights', 'quota', 'azd']);
  const noToken = await preflight([], { token: () => { throw new Error('no token'); } });
  assert.match(noToken.checks.find((entry) => entry.id === 'fabric').fix, /az login --tenant/);
});

test('the model of a run is said when it is not validated or retires soon, and a model outside the list is a failure of its own', () => {
  const at = (day) => Date.parse(`${day}T00:00:00Z`);
  assert.deepEqual(modelNotes('gpt-6.1-terra', at('2026-12-08')), [], 'the validated default, far from its retirement, has nothing to say');
  assert.deepEqual(modelNotes('gpt-6.1-sol', at('2026-12-08')), [], 'the other validated model has nothing to say either');
  // A listed model whose evals have not been run is a warning that says what was validated instead.
  MODELS['gpt-6.1-sol'].validated = false;
  let pending;
  try {
    pending = modelNotes('gpt-6.1-sol', at('2026-12-08'));
  } finally {
    MODELS['gpt-6.1-sol'].validated = true;
  }
  assert.deepEqual(pending.map((entry) => [entry.id, entry.status]), [['model', 'warn']]);
  assert.match(pending[0].detail, /^gpt-6\.1-sol: its validation is pending, the evals of this repository were run on gpt-6\.1-terra, not on it$/);
  assert.match(pending[0].fix, /Use --model gpt-6\.1-terra \(notebook: model = "gpt-6\.1-terra"\) for the behavior that was validated/);
  const near = modelNotes('gpt-6.1-terra', at('2027-08-01'));
  assert.deepEqual(near.map((entry) => [entry.id, entry.status]), [['model-retirement', 'warn']]);
  assert.equal(near[0].detail, 'gpt-6.1-terra retires on 2027-10-26 (in 86 days)');
  assert.match(near[0].fix, /410 Gone.*docs\/deployment\.md#model-retirement/);
  assert.equal(modelNotes('gpt-6.1-terra', at('2027-07-28')).length, 1, 'from 90 days before');
  assert.equal(modelNotes('gpt-6.1-terra', at('2027-07-27')).length, 0, 'and not before');
  assert.equal(modelNotes('gpt-6.1-terra', at('2027-11-02'))[0].detail, 'gpt-6.1-terra was retired on 2027-10-26: Azure no longer serves it');
  const outside = modelNotes('gpt-5.5');
  assert.deepEqual(outside.map((entry) => [entry.id, entry.status]), [['model', 'fail']]);
  assert.match(outside[0].fix, /The models are: gpt-6\.1-terra \(validated, retires 2027-10-26\), gpt-6\.1-sol \(validated, retires 2028-03-11\)/);
});

test('a Node.js below the floors is refused with how to get one on Windows, macOS and Linux, and each line of the message is kept under its arrow', async () => {
  for (const [version, supported] of [['20.18.9', false], ['20.19.0', true], ['22.11.9', false], ['22.12.0', true], ['23.9.0', false], ['24.0.0', true], ['18.20.4', false]]) assert.equal(nodeSupported(version), supported, version);
  assert.deepEqual(NODE_FLOORS, { 20: [20, 19, 0], 22: [22, 12, 0], 24: [24, 0, 0] }, 'the oldest of each supported line (the floors that Vite 8, which builds the app, declares)');
  const refused = await preflight([], { nodeVersion: '20.11.0' });
  const node = refused.checks.find((entry) => entry.id === 'node');
  assert.equal(node.status, 'fail');
  assert.match(node.detail, /^v20\.11\.0 is not supported by the Rayfin CLI and the app's build \(needs 20\.19 or newer 20\.x, 22\.12 or newer 22\.x, or 24\)$/);
  assert.equal(node.fix, NODE_HELP);
  assert.match(node.fix, /^Install Node\.js 24 \(or 22\.12 or newer, or 20\.19 or newer\), open a new terminal and check it with: node --version\n/);
  assert.match(node.fix, /\n {2}Windows: .*https:\/\/nodejs\.org\/en\/download.*winget install OpenJS\.NodeJS\.LTS/);
  assert.match(node.fix, /\n {2}macOS: +.*https:\/\/nodejs\.org\/en\/download.*brew install node@24/);
  assert.match(node.fix, /\n {2}Linux: +.*https:\/\/nodejs\.org\/en\/download.*nvm install 24/);
  assert.equal(refused.ok, false);
  assert.match(formatChecks(refused.checks), /\[FAIL\] Node\.js +v20\.11\.0 is not supported[^\n]*\n {9}-> Install Node\.js 24 [^\n]*\n {14}Windows: [^\n]*\n {14}macOS: +[^\n]*\n {14}Linux: +/, 'the other lines are indented under the first');
  assert.equal(statusOf(await preflight([], { nodeVersion: '20.19.0' })).node, 'ok');
});

test('a project folder that cmd.exe cannot work from stops the run as a failing check on Windows, whichever steps run; it says nothing elsewhere or for a good folder', async () => {
  const unsafe = { platform: 'win32', projectDir: 'C:\\R&D\\planner' };
  const refused = await preflight([], unsafe);
  const folder = refused.checks.find((entry) => entry.id === 'folder');
  assert.equal(folder.status, 'fail');
  assert.equal(folder.label, 'Project folder');
  assert.equal(folder.detail, 'the path of the project, "C:\\R&D\\planner", holds "&"');
  assert.match(folder.fix, /^On Windows the build of the app runs through cmd\.exe.*then run again\.$/);
  assert.equal(refused.ok, false);
  assert.match(formatChecks(refused.checks), /\[FAIL\] Project folder +the path of the project/);
  assert.match((await preflight([], { platform: 'win32', projectDir: '\\\\server\\share\\planner' })).checks.find((entry) => entry.id === 'folder').detail, /starts with two backslashes/);
  assert.equal(statusOf(await preflight(['--skip-rayfin'], unsafe)).folder, 'fail', 'step 1 runs the Azure CLI from the folder too');
  for (const [what, deps] of [['Linux', { platform: 'linux', projectDir: unsafe.projectDir }], ['a good folder', { platform: 'win32', projectDir: 'C:\\src\\planner' }]]) {
    assert.equal(statusOf(await preflight([], deps)).folder, undefined, what);
  }
});

test('the tenant settings are read as the deployer in step 2: a Fabric administrator is told what is off, a deployer who is not one is told once what exercises each setting instead, and a person is not asked about service principals', async () => {
  const asked = [];
  const stub = (options) => async (method, route, body) => { asked.push(route); return fabricStub(options)(method, route, body); };
  const admin = await preflight([], { fabric: stub() });
  assert.equal(statusOf(admin)['tenant-settings'], 'ok');
  assert.deepEqual(asked.filter((route) => route.startsWith('/admin')), ['/admin/tenantsettings'], 'one call');
  assert.match(admin.checks.find((entry) => entry.id === 'tenant-settings').detail, /^read as a Fabric administrator: the 3 settings that are needed are on for the tenant, and the 2 that should be off are off\. Not looked at: "Fabric Apps \(preview\)"/);

  const off = await preflight([], { fabric: fabricStub({ settings: settingsAsNeeded({ CreateAppWorkspaces: false }) }) });
  assert.equal(statusOf(off)['tenant-settings'], 'fail');
  assert.equal(off.ok, false, 'the run stops before anything is created');
  assert.match(formatChecks(off.checks), /\[FAIL\] Tenant settings +"CreateAppWorkspaces" \(CreateAppWorkspaces\) is off for the tenant: creating the workspace of the app[^\n]*\n +-> A Fabric administrator turns a setting on in the Fabric admin portal, Tenant settings\./);
  assert.equal(statusOf(off).fabric, 'ok', 'the other checks still run');
  const warned = await preflight([], { fabric: fabricStub({ settings: settingsAsNeeded({ DatasetExecuteQueries: false, EnforceStrictCspForStaticHostedFabricApps: true }) }) });
  assert.equal(statusOf(warned)['tenant-settings'], 'warn');
  assert.equal(warned.ok, true, 'what the deployment does not need, and what is only a change for the app, do not stop it');
  assert.equal(statusOf(await preflight(['--skip-fuam'], { fabric: fabricStub({ settings: settingsAsNeeded({ DatasetExecuteQueries: false }) }) }))['tenant-settings'], 'ok', 'FUAM is not read without FUAM');

  const refusing = (status) => async (method, route, body) => (route === '/admin/tenantsettings' ? { status, json: { errorCode: 'Forbidden' } } : fabricStub()(method, route, body));
  const person = await preflight([], { fabric: refusing(403) });
  const note = person.checks.find((entry) => entry.id === 'tenant-settings');
  assert.equal(note.status, 'warn');
  assert.equal(person.ok, true, 'normal for a deployer who is not a Fabric administrator: never a failure');
  assert.match(note.detail, /^not read \(HTTP 403\): Fabric did not let this account list the tenant settings\./);
  assert.ok(note.detail.includes('\n  - Users can create Fabric items (FabricGAWorkloads): only the run itself tests it, when it creates the app') && note.detail.includes('\n  - Create workspaces (CreateAppWorkspaces)'));
  assert.ok(!note.detail.includes('ServicePrincipalAccess'));
  assert.match(formatChecks(person.checks), /\[warn\] Tenant settings +not read \(HTTP 403\)[^\n]*\n {32}- Users can create Fabric items/, 'the names stay under their label, two columns in');
  assert.match(formatChecks(person.checks), /Ready to deploy \(1 warning\)\./);

  const principal = { ...account, user: { name: '99999999-9999-4999-8999-999999999999', type: 'servicePrincipal' } };
  const table = [[/^az ad sp show/, ok('object-id\n')], [/^az account show/, ok(principal)], ...baseTable()];
  const asPrincipal = await preflight(['--workspace-id', WS], { table, fabric: refusing(401) });
  const names = asPrincipal.checks.find((entry) => entry.id === 'tenant-settings').detail;
  assert.ok(names.includes('(ServicePrincipalAccessPermissionAPIs)') && !names.includes('(ServicePrincipalAccessGlobalAPIs)'), 'a service principal that deploys into a workspace it was given');
  const blocked = await preflight([], { table, fabric: fabricStub({ settings: settingsAsNeeded({ ServicePrincipalAccessGlobalAPIs: false }) }) });
  assert.equal(statusOf(blocked)['tenant-settings'], 'fail', 'and one that creates the workspace needs the other setting too');
});

test('the workspace setting is not a failure when the workspace that would be created is there already, and the settings are not read by a run without step 2', async () => {
  const stub = (settings, workspaces) => async (method, route, body) => {
    if (route === '/workspaces') return { status: 200, json: { value: workspaces } };
    return fabricStub({ settings })(method, route, body);
  };
  const off = settingsAsNeeded({ CreateAppWorkspaces: false });
  const there = await preflight([], { fabric: stub(off, [{ id: WS, displayName: 'AI Capacity Planner' }]) });
  assert.equal(statusOf(there)['tenant-settings'], 'ok');
  assert.match(there.checks.find((entry) => entry.id === 'tenant-settings').detail, /is off, which does not matter here: the workspace of the app is there already/);
  const named = await preflight(['--workspace-name', 'Planner team'], { fabric: stub(off, [{ id: WS, displayName: 'Planner team' }]) });
  assert.equal(statusOf(named)['tenant-settings'], 'ok', 'the name that was given');
  const absent = await preflight([], { fabric: stub(off, [{ id: WS, displayName: 'FUAM' }]) });
  assert.equal(statusOf(absent)['tenant-settings'], 'fail');
  assert.equal((await preflight(['--workspace-id', SALES_WS], { fabric: stub(off, []) })).checks.find((entry) => entry.id === 'tenant-settings').detail.split('\n')[0].includes('CreateAppWorkspaces'), false, 'a workspace that is given is not created');

  const never = async () => { throw new Error('the tenant settings are only read in step 2'); };
  for (const args of [['--skip-rayfin'], ['--what-if']]) assert.equal(statusOf(await preflight(args, { fabric: never }))['tenant-settings'], undefined, args.join(' '));
});

test('--rayfin-login needs keytar, and an install that cannot load it is a failing check before step 1 creates anything; without the option keytar is not looked at', async () => {
  const never = () => { throw new Error('keytar is only looked at for --rayfin-login'); };
  const plain = await preflight([], { keytarProblem: never });
  assert.equal(plain.checks.find((entry) => entry.id === 'rayfin').detail, 'installed');
  assert.equal((await preflight([], { keytarProblem: never, exists: () => false })).checks.find((entry) => entry.id === 'rayfin').detail, 'will be installed by the deployment (npm ci --ignore-scripts, a couple of minutes)');

  const loads = await preflight(['--rayfin-login'], { keytarProblem: () => undefined });
  assert.deepEqual([loads.checks.find((entry) => entry.id === 'rayfin').status, loads.checks.find((entry) => entry.id === 'rayfin').detail], ['ok', 'installed, and keytar loads']);
  const broken = await preflight(['--rayfin-login'], { keytarProblem: () => 'Error: Cannot find module keytar' });
  const rayfin = broken.checks.find((entry) => entry.id === 'rayfin');
  assert.equal(rayfin.status, 'fail');
  assert.equal(broken.ok, false);
  assert.equal(rayfin.detail, 'installed, but keytar does not load, and --rayfin-login needs it (Error: Cannot find module keytar)');
  assert.match(rayfin.fix, /In the project folder run: npm rebuild keytar --ignore-scripts=false[\s\S]*leave --rayfin-login out/);
  const fresh = await preflight(['--rayfin-login'], { keytarProblem: never, exists: () => false });
  assert.equal(fresh.checks.find((entry) => entry.id === 'rayfin').status, 'ok');
  assert.match(fresh.checks.find((entry) => entry.id === 'rayfin').detail, /will be installed by the deployment with the install scripts of its packages, because --rayfin-login needs keytar/);
});

test('quota that falls short is looked at in the other regions and for the other model: the advice names what has quota, and no other region when none has (QA D-021)', async () => {
  const exhausted = (model) => ok([{ name: { value: `OpenAI.GlobalStandard.${model}` }, limit: 1000, currentValue: 1000 }]);
  const listings = (byLocation) => [
    ...Object.entries(byLocation).map(([location, answer]) => [new RegExp(`^az cognitiveservices usage list --location ${location}\\b`), answer]),
    ...baseTable(),
  ];
  const asked = [];
  const progress = (line) => asked.push(line);
  // Exhausted in the region of the run and in every other region that was looked at: another region is not suggested.
  const everywhere = await preflight([], { progress, table: listings({ swedencentral: exhausted(DEFAULT_MODEL), eastus2: exhausted(DEFAULT_MODEL), westus3: exhausted(DEFAULT_MODEL), uksouth: exhausted(DEFAULT_MODEL), francecentral: exhausted(DEFAULT_MODEL) }) });
  const failed = everywhere.checks.find((entry) => entry.id === 'quota');
  assert.equal(failed.status, 'fail');
  assert.match(failed.detail, /0 of 1000 \(thousand tokens per minute\) free/);
  assert.match(failed.fix, /^0 is free and the advisor needs at least 200\. gpt-6\.1-terra has no free quota in the other regions that were looked at \(eastus2, westus3, uksouth, francecentral\), so another region does not help\. Or ask for more quota in the Azure portal \(Quotas\)\.$/);
  assert.doesNotMatch(failed.fix, /use --location/);
  assert.ok(asked.includes('  looking at the quota in eastus2 ...') && asked.includes('  looking at the quota in francecentral ...'), 'each region says so when it is looked at');
  assert.ok(!asked.includes('  looking at the quota in swedencentral ...'), 'the region of the run is not looked at again');

  // The other model has quota here, and another region has quota for this one.
  const mixed = [{ name: { value: `OpenAI.GlobalStandard.${DEFAULT_MODEL}` }, limit: 1000, currentValue: 1000 }, { name: { value: 'OpenAI.GlobalStandard.gpt-6.1-sol' }, limit: 1000, currentValue: 300 }];
  const withWays = await preflight([], { table: listings({
    swedencentral: ok(mixed), eastus2: exhausted(DEFAULT_MODEL), westus3: ok([{ name: { value: `OpenAI.GlobalStandard.${DEFAULT_MODEL}` }, limit: 1000, currentValue: 100 }]),
    uksouth: exhausted(DEFAULT_MODEL), francecentral: exhausted(DEFAULT_MODEL),
  }) });
  const ways = withWays.checks.find((entry) => entry.id === 'quota').fix;
  assert.match(ways, /gpt-6\.1-sol has 700 free in swedencentral: use --model gpt-6\.1-sol \(notebook: model = "gpt-6\.1-sol"\)\. It is validated\./);
  assert.match(ways, /gpt-6\.1-terra has free quota in westus3 \(900\): use --location <region> \(notebook: location = "<region>"\)/);
  assert.match(ways, /Or ask for more quota in the Azure portal \(Quotas\)\.$/);

  // Nothing is looked at when the quota is enough, or when the default is only lowered.
  let regionsLooked = 0;
  const counting = (answer) => (line) => { if (/^az cognitiveservices usage list --location (?!swedencentral)/.test(line)) regionsLooked += 1; return answer; };
  assert.equal(statusOf(await preflight([], { table: [[/^az cognitiveservices usage list/, counting(ok(usage(2000, 1000)))], ...baseTable()] })).quota, 'ok');
  assert.equal(regionsLooked, 0);
  assert.equal(statusOf(await preflight([], { table: [[/^az cognitiveservices usage list/, counting(ok(usage(2000, 1700)))], ...baseTable()] })).quota, 'warn');
  assert.equal(regionsLooked, 0, 'a default that is lowered to what is free is not a shortage');
});

test('every model of --allowed-models is looked up and shown on a line of its own, and an id that cannot be read stops the run with what to do', async () => {
  const OTHER = '99999999-9999-4999-8999-999999999999';
  const asked = [];
  const resolve = async (ids) => { asked.push(ids); return new Map([[SALES, { kind: 'found', itemType: 'SemanticModel', workspaceId: SALES_WS }], [OTHER, { kind: 'missing' }]]); };
  const result = await preflight(['--allowed-models', `${SALES}, ${OTHER.toUpperCase()}, ${SALES}`], { resolveItems: resolve });
  assert.deepEqual(asked, [[SALES, OTHER]], 'the ids are looked up as the secret will hold them: lower case, each once');
  assert.deepEqual(result.checks.filter((entry) => entry.id.startsWith('allowed-model')).map((entry) => [entry.id, entry.status]), [['allowed-model-1', 'ok'], ['allowed-model-2', 'fail']]);
  assert.equal(result.ok, false, 'an id that cannot be read stops the deployment before it creates anything');
  const text = formatChecks(result.checks);
  assert.match(text, /\[ ok \] Allowed model +"Sales model" \(77777777[^\n]*in the workspace "Sales", on the capacity Cap One \(F8, Active\)/);
  assert.match(text, /\[FAIL\] Allowed model +99999999-9999-4999-8999-999999999999 was not found, or this account cannot read it\n +-> A model's id is the GUID after \/semanticmodels\//);
});

test('without --allowed-models the models are not looked up: --allow-all-models is a warning that says what it lets people do, and a run with neither is told what a deployment needs', async () => {
  const resolve = async () => { throw new Error('no id to look up'); };
  const all = await preflight(['--allow-all-models'], { resolveItems: resolve });
  const warned = all.checks.find((entry) => entry.id === 'allowed-models');
  assert.equal(warned.status, 'warn');
  assert.equal(warned.detail, 'every semantic model the deployer can read (--allow-all-models)');
  assert.match(warned.fix, /every person who can open the app run model inspection, value look-ups and test queries on every semantic model that the person who deploys can read/);
  assert.equal(all.ok, true, 'a warning does not stop a deployment');

  const neither = await checksOf(['--subscription', SUB, '--fuam-workspace', 'FUAM'], { resolveItems: resolve });
  assert.equal(neither.ok, true, 'run on its own, to see where FUAM is, the preflight does not insist on the choice: the deployment scripts do');
  const told = neither.checks.find((entry) => entry.id === 'allowed-models');
  assert.equal(told.status, 'warn');
  assert.match(told.detail, /not given: a deployment of the app needs --allowed-models <ids> or --allow-all-models/);
  assert.match(told.fix, /GUID after \/semanticmodels\//);

  // Step 1 does not read or set the models, so nothing about them is checked.
  for (const args of [['--skip-rayfin'], ['--what-if']]) {
    const stepOne = await preflight(args, { resolveItems: resolve });
    assert.ok(!stepOne.checks.some((entry) => entry.id.startsWith('allowed-model')), args.join(' '));
  }
});

test('the lookup of the models uses the token of the signed-in account against Fabric IQ, and a token that cannot be had makes it a warning, not a crash', async () => {
  const sent = [];
  const fetchStub = async (url, init) => {
    sent.push({ url: String(url), auth: init.headers.Authorization, method: JSON.parse(init.body).method });
    const body = JSON.parse(init.body);
    const text = body.method === 'tools/call' ? JSON.stringify({ result: { content: [{ type: 'text', text: JSON.stringify({ fabricItemId: SALES, itemType: 'SemanticModel', workspaceId: SALES_WS }) }] } }) : '{}';
    return { status: 200, headers: { get: () => 'session' }, text: async () => text };
  };
  const result = await checksOf(['--subscription', SUB, '--fuam-workspace', 'FUAM', '--allowed-models', SALES], { resolveItems: undefined, fetch: fetchStub });
  assert.equal(statusOf(result)['allowed-model-1'], 'ok');
  assert.deepEqual(sent.map((call) => call.method), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.ok(sent.every((call) => call.url === 'https://api.fabric.microsoft.com/v1/mcp/fabriciq' && call.auth === 'Bearer a-token'));

  const noToken = await checksOf(['--subscription', SUB, '--fuam-workspace', 'FUAM', '--allowed-models', SALES], { resolveItems: undefined, token: () => { throw new Error('no token'); } });
  assert.equal(statusOf(noToken).fabric, 'fail', 'the Fabric check says so');
  assert.equal(statusOf(noToken)['allowed-models'], 'warn');
  assert.match(noToken.checks.find((entry) => entry.id === 'allowed-models').detail, /the models could not be looked up \(no token\)/);
});

test('each check says so when it starts, so that a run that takes a minute is not silent, and nothing is printed unless a progress function is given', async () => {
  const lines = [];
  await preflight([], { progress: (line) => lines.push(line) });
  assert.deepEqual(lines.slice(0, 4), ['  checking Node.js ...', '  checking Azure CLI ...', '  checking Azure sign-in ...', '  checking Subscription ...']);
  for (const label of ['Microsoft Entra', 'Model quota', 'Azure Developer CLI', 'Fabric access', 'Rayfin CLI', 'FUAM']) assert.ok(lines.includes(`  checking ${label} ...`), label);
  assert.ok(lines.some((line) => line.startsWith('  checking the allowed model ')), 'and each model');
  assert.ok(lines.includes('  reading how recent FUAM\'s data is (capacity Cap One) ...'), 'and the data of FUAM, for the capacity of the model');
  const quiet = [];
  const original = console.log;
  console.log = (...args) => quiet.push(args.join(' '));
  try { await preflight([]); } finally { console.log = original; }
  assert.deepEqual(quiet, [], 'the preflight prints nothing by itself: the script that runs it does');
});

// The Fabric REST API with FUAM's refresh pipeline in it: `runs` are its job instances, `definition` the answer of Get Item Definition.
const PIPE = '33333333-3333-4333-8333-333333333333';
const withPipeline = ({ runs = [], definition = { status: 403, json: {} } } = {}) => async (method, route) => {
  if (route === `/workspaces/${WS}/items?type=DataPipeline`) return { status: 200, json: { value: [{ id: PIPE, displayName: 'Load_Capacity_Metrics_E2E' }] } };
  if (route === `/workspaces/${WS}/items/${PIPE}/jobs/instances`) return { status: 200, json: { value: runs } };
  if (route === `/workspaces/${WS}/items/${PIPE}/getDefinition`) return definition;
  return fabricStub()(method, route);
};

test('how recent FUAM\'s data is is read for the capacity of each model the app may read, as this account: an old reading is a warning with the remedy, and never stops the run', async () => {
  const asked = [];
  const reading = (time) => async (call) => { asked.push(call); return newestReading(time)(); };
  const fresh = await preflight([], { executeQuery: reading('2026-11-12T10:00:00') });
  assert.equal(statusOf(fresh)['fuam-data-1'], 'ok');
  assert.equal(statusOf(fresh)['fuam-pipeline'], undefined, 'the pipeline is only looked at when the data is old');
  assert.deepEqual({ workspaceId: asked[0].workspaceId, modelId: asked[0].modelId }, { workspaceId: WS, modelId: MODEL }, 'FUAM\'s core model, in its workspace');
  assert.match(asked[0].dax, new RegExp(`CapacityId\\] IN \\{ "${CAP}" \\}`), 'the capacity that the Sales model is on');

  const old = await preflight([], { executeQuery: reading('2026-11-11T09:00:00'), fabric: withPipeline({
    runs: [{ status: 'Failed', invokeType: 'Manual', startTimeUtc: '2026-11-10T08:00:00', failureReason: { message: 'Capacity Metrics data structure is not compatible' } }],
  }) });
  assert.equal(old.ok, true, 'a warning does not stop the run');
  assert.equal(statusOf(old)['fuam-data-1'], 'warn');
  assert.equal(statusOf(old)['fuam-pipeline'], 'warn');
  const shown = formatChecks(old.checks);
  assert.match(shown, /\[warn\] FUAM data +the capacity "Cap One": the newest reading is 27 hours old \(2026-11-11 09:00 UTC\): older than 6 hours[^\n]*\n +-> Run Load_Capacity_Metrics_E2E in the FUAM workspace "FUAM"/);
  assert.match(shown, /\[warn\] FUAM pipeline +Load_Capacity_Metrics_E2E in "FUAM": last run Failed on 2026-11-10 08:00 UTC: Capacity Metrics data structure is not compatible/);
  assert.match(shown, /could not be read: its parameters \(HTTP 403: reading the definition needs read and write access to the pipeline/);
  assert.match(shown, /Ready to deploy \(2 warnings\)\./);
});

test('with every model allowed FUAM\'s newest reading of any capacity is read, and without FUAM nothing is asked about it', async () => {
  const asked = [];
  const reading = async (call) => { asked.push(call); return freshFuam(); };
  const everything = await preflight(['--allow-all-models'], { executeQuery: reading });
  assert.equal(asked.length, 1);
  assert.doesNotMatch(asked[0].dax, /CapacityId/, 'no capacity is known: the newest reading of all');
  assert.match(everything.checks.find((entry) => entry.id === 'fuam-data-1').detail, /^FUAM \(any capacity\): the newest reading is 2 hours old/);

  const never = async () => { throw new Error('FUAM must not be asked'); };
  assert.equal(statusOf(await preflight(['--skip-fuam'], { executeQuery: never }))['fuam-data-1'], undefined);
  const unnamed = await checksOf(['--subscription', SUB, '--allowed-models', SALES], { executeQuery: never });
  assert.equal(statusOf(unnamed).fuam, 'fail');
  assert.equal(statusOf(unnamed)['fuam-data-1'], undefined, 'FUAM that was not found is not asked');
  const broken = await preflight([], { executeQuery: async () => { throw new Error('boom'); } });
  assert.equal(statusOf(broken)['fuam-data-1'], 'warn', 'whatever goes wrong in the reading is a warning');
  assert.equal(broken.ok, true);
});

test('the reading of FUAM uses a token for the Power BI API of the signed-in account, and a token that cannot be had is a warning', async () => {
  const resources = [];
  const sent = [];
  const stub = async (url, init) => { sent.push({ url: String(url), auth: init.headers.Authorization }); return { status: 200, text: async () => JSON.stringify({ results: [{ tables: [{ rows: [{ '[newest]': '2026-11-12T10:00:00' }] }] }] }) }; };
  const result = await preflight([], { executeQuery: undefined, fetch: stub, token: (resource) => { resources.push(resource); return 'a-token'; } });
  assert.equal(statusOf(result)['fuam-data-1'], 'ok');
  assert.ok(resources.includes('https://analysis.windows.net/powerbi/api'));
  assert.deepEqual(sent, [{ url: `https://api.powerbi.com/v1.0/myorg/groups/${WS}/datasets/${MODEL}/executeQueries`, auth: 'Bearer a-token' }]);

  const noToken = await preflight([], { executeQuery: undefined, fetch: stub, token: (resource) => { if (/powerbi/.test(resource)) throw new Error('no token'); return 'a-token'; } });
  assert.equal(statusOf(noToken)['fuam-data-1'], 'warn');
  assert.match(noToken.checks.find((entry) => entry.id === 'fuam-data-1').detail, /no token for the Power BI API can be issued for this sign-in/);
  assert.equal(noToken.ok, true);
});
