import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NEEDED_RIGHTS, actionMatches, allowedBy, azureRightsCheck, missingRights, permissionsUrl, readPermissions } from '../scripts/lib/azure-rights.mjs';

const SUB = '55555555-5555-4555-8555-555555555555';
const SUBSCRIPTION_URL = `https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`;
const GROUP_URL = `https://management.azure.com/subscriptions/${SUB}/resourceGroups/rg-team-foundry/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`;

// The permissions Azure lists for a role: what the built-in roles of that name hold.
const permission = (actions, notActions = []) => ({ actions, notActions, dataActions: [], notDataActions: [] });
const OWNER = permission(['*']);
const CONTRIBUTOR = permission(['*'], ['Microsoft.Authorization/*/Delete', 'Microsoft.Authorization/*/Write', 'Microsoft.Authorization/elevateAccess/Action', 'Microsoft.Blueprint/blueprintAssignments/write', 'Microsoft.Blueprint/blueprintAssignments/delete']);
const ACCESS_ADMINISTRATOR = permission(['*/read', 'Microsoft.Authorization/*', 'Microsoft.Support/*']);
const READER = permission(['*/read']);

const answering = (table) => async (method, url) => {
  const answer = table[url];
  if (answer instanceof Error) throw answer;
  return answer ?? { status: 404, json: {} };
};
const listed = (...entries) => ({ status: 200, json: { value: entries } });
const check = (entries, extra = {}) => azureRightsCheck({ request: answering({ [SUBSCRIPTION_URL]: listed(...entries) }), subscription: SUB, ...extra });

test('a pattern of a role matches an action whatever its letter case, with * standing for any characters, and nothing else in it is special', () => {
  assert.equal(actionMatches('*', 'Microsoft.Authorization/roleAssignments/write'), true);
  assert.equal(actionMatches('Microsoft.Authorization/*', 'Microsoft.Authorization/roleAssignments/write'), true);
  assert.equal(actionMatches('MICROSOFT.AUTHORIZATION/ROLEASSIGNMENTS/WRITE', 'Microsoft.Authorization/roleAssignments/write'), true, 'whatever the letter case');
  assert.equal(actionMatches('microsoft.authorization/roleassignments/*', 'Microsoft.Authorization/roleAssignments/write'), true);
  assert.equal(actionMatches('Microsoft.Authorization/*/Write', 'Microsoft.Authorization/roleAssignments/write'), true, 'a * in the middle');
  assert.equal(actionMatches('Microsoft.Authorization/*/Write', 'Microsoft.Authorization/roleAssignments/read'), false);
  assert.equal(actionMatches('*/read', 'Microsoft.Authorization/roleAssignments/write'), false);
  assert.equal(actionMatches('*/read', 'Microsoft.Resources/subscriptions/resourceGroups/read'), true);
  assert.equal(actionMatches('Microsoft.Authorization/roleAssignments', 'Microsoft.Authorization/roleAssignments/write'), false, 'the whole action, not a start of it');
  assert.equal(actionMatches('Microsoft.Authorization/roleAssignments/write', 'Microsoft.Authorization/roleAssignments/write2'), false);
  assert.equal(actionMatches('Microsoft.A(b)/x.y/write', 'Microsoft.Axb/xzy/write'), false, 'a dot or a parenthesis is only itself');
  assert.equal(actionMatches('Microsoft.A(b)/x.y/write', 'Microsoft.A(b)/x.y/write'), true);
  assert.equal(actionMatches(undefined, 'a'), false);
  assert.equal(actionMatches(42, 'a'), false);
});

test('an action is allowed when a role allows it and the same role does not take it away: the roles are not added up before the exclusions', () => {
  const write = 'Microsoft.Authorization/roleAssignments/write';
  assert.equal(allowedBy([OWNER], write), true);
  assert.equal(allowedBy([CONTRIBUTOR], write), false, 'Contributor allows everything except the writes of Microsoft.Authorization');
  assert.equal(allowedBy([CONTRIBUTOR], 'Microsoft.CognitiveServices/accounts/write'), true);
  assert.equal(allowedBy([READER], 'Microsoft.CognitiveServices/accounts/write'), false);
  assert.equal(allowedBy([CONTRIBUTOR, ACCESS_ADMINISTRATOR], write), true, 'the other role allows it, and the exclusions of Contributor are not those of that role');
  assert.equal(allowedBy([], write), false);
  assert.equal(allowedBy(undefined, write), false);
  assert.equal(allowedBy([{ actions: ['*'] }], write), true, 'a role without notActions');
  assert.equal(allowedBy([{ notActions: [] }], write), false, 'a role without actions');
  assert.equal(allowedBy([null, 'x', { actions: [write] }], write), true, 'entries that are not roles are skipped');
});

test('what the deployment needs is what infra/main.bicep and its module create: a write right for each resource, and for the deployment itself', () => {
  const bicep = ['infra/main.bicep', 'infra/modules/foundry.bicep'].map((file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')).join('\n');
  const types = [...bicep.matchAll(/^resource \w+ '([^@']+)@[^']+'/gm)].map((match) => match[1]);
  assert.ok(types.length >= 5, `read only ${types.length} resources from the templates`);
  // The write right of a resource type is its path with /write; a resource group is written through the subscription's resourceGroups.
  const writeOf = (type) => (type === 'Microsoft.Resources/resourceGroups' ? 'Microsoft.Resources/subscriptions/resourceGroups/write' : `${type}/write`);
  const needed = NEEDED_RIGHTS.map((right) => right.action);
  assert.deepEqual(types.map(writeOf).filter((action) => !needed.includes(action)), [], 'a resource of the templates whose write right the check does not ask for');
  assert.deepEqual(needed.filter((action) => !types.map(writeOf).includes(action)), ['Microsoft.Resources/deployments/write'], 'a right that no resource needs, except the one that starts the deployment');
  assert.match(bicep, /^module foundry '/m, 'the module is deployed inside the group, which the deployments right of the subscription covers');
  assert.match(bicep, /^targetScope = 'subscription'$/m, 'the deployment starts on the subscription');
  assert.deepEqual(NEEDED_RIGHTS.map((right) => right.scope), ['subscription', 'group', 'group', 'group', 'group', 'group']);
  for (const right of NEEDED_RIGHTS) assert.match(right.words, /^Your account cannot .* \(Microsoft\.[A-Za-z]+\/[A-Za-z/]+\): ask for /, right.action);
  const roles = NEEDED_RIGHTS.find((right) => right.action.endsWith('roleAssignments/write')).words;
  assert.equal(roles, 'Your account cannot assign roles on this subscription (Microsoft.Authorization/roleAssignments/write): ask for Owner, or Contributor and User Access Administrator');
});

test('a pattern with many stars is matched at once: runs of * are one, whatever a role definition holds', () => {
  const started = Date.now();
  assert.equal(actionMatches(`${'*'.repeat(5000)}x`, 'Microsoft.CognitiveServices/accounts/deployments/write'), false);
  assert.equal(actionMatches(`Microsoft.${'*'.repeat(5000)}/write`, 'Microsoft.CognitiveServices/accounts/deployments/write'), true);
  assert.ok(Date.now() - started < 1000, 'bounded');
});

test('Owner can do everything the deployment does', async () => {
  const result = await check([OWNER]);
  assert.equal(result.status, 'ok');
  assert.equal(result.detail, 'your roles allow creating the resource group, the Foundry account, project and model deployment, and assigning the Azure AI User role (read from the roles you hold on the subscription; deny assignments, Azure Policy, locks and the conditions of role assignments are not checked)');
  assert.equal(result.fix, undefined);
});

test('Contributor alone cannot assign the role: a failing check that names that right and who gives it, and only that one', async () => {
  const result = await check([CONTRIBUTOR]);
  assert.equal(result.status, 'fail');
  assert.equal(result.detail, 'Your account cannot assign roles on this subscription (Microsoft.Authorization/roleAssignments/write): ask for Owner, or Contributor and User Access Administrator');
  assert.match(result.fix, /^Ask the owner of the subscription for the rights above, then run again\./);
  assert.match(result.fix, /Privileged Identity Management has to be activated first/);
  assert.match(result.fix, /deny assignments, Azure Policy, locks and the conditions of role assignments are not checked, and any of them can still refuse the deployment/);
});

test('Contributor and User Access Administrator, as two role assignments, can do it: what one grants is not cancelled by the exclusions of the other', async () => {
  assert.equal((await check([CONTRIBUTOR, ACCESS_ADMINISTRATOR])).status, 'ok');
  assert.equal((await check([ACCESS_ADMINISTRATOR, CONTRIBUTOR])).status, 'ok', 'whatever the order');
  const custom = permission(['Microsoft.Authorization/roleAssignments/write']);
  assert.equal((await check([CONTRIBUTOR, custom])).status, 'ok', 'two role assignments whose union allows it');
});

test('a reader, or no role at all, is told every right it lacks, one line each, so that everything can be asked for at once', async () => {
  for (const entries of [[READER], []]) {
    const result = await check(entries);
    assert.equal(result.status, 'fail');
    assert.equal(result.detail.split('\n').length, NEEDED_RIGHTS.length);
    assert.match(result.detail, /^Your account cannot start a deployment on this subscription \(Microsoft\.Resources\/deployments\/write\): ask for Contributor or Owner on the subscription: this template is deployed at the subscription level, so a role on one resource group is not enough$/m);
    assert.match(result.detail, /^Your account cannot create the resource group \(Microsoft\.Resources\/subscriptions\/resourceGroups\/write\): ask for Contributor or Owner$/m);
    assert.match(result.detail, /^Your account cannot create the Microsoft Foundry account \(Microsoft\.CognitiveServices\/accounts\/write\): ask for Contributor or Owner$/m);
    assert.match(result.detail, /^Your account cannot create the Foundry project \(Microsoft\.CognitiveServices\/accounts\/projects\/write\): ask for Contributor or Owner$/m);
    assert.match(result.detail, /^Your account cannot create the model deployment \(Microsoft\.CognitiveServices\/accounts\/deployments\/write\): ask for Contributor or Owner$/m);
    assert.match(result.detail, /^Your account cannot assign roles on this subscription \(Microsoft\.Authorization\/roleAssignments\/write\): ask for Owner, or Contributor and User Access Administrator$/m);
  }
});

test('a custom role is read as written: its actions, and the notActions of that same role', async () => {
  const deployer = permission(['Microsoft.Resources/*', 'Microsoft.CognitiveServices/*', 'Microsoft.Authorization/roleAssignments/*'], ['Microsoft.CognitiveServices/accounts/deployments/write']);
  const result = await check([deployer]);
  assert.equal(result.status, 'fail');
  assert.equal(result.detail, 'Your account cannot create the model deployment (Microsoft.CognitiveServices/accounts/deployments/write): ask for Contributor or Owner');
  const mended = await check([deployer, permission(['Microsoft.CognitiveServices/accounts/deployments/write'])]);
  assert.equal(mended.status, 'ok', 'a second role that allows it');
  const narrow = permission(['microsoft.resources/deployments/write', 'MICROSOFT.RESOURCES/SUBSCRIPTIONS/RESOURCEGROUPS/WRITE', 'Microsoft.CognitiveServices/accounts/write', 'Microsoft.CognitiveServices/accounts/projects/write',
    'Microsoft.CognitiveServices/accounts/deployments/write', 'microsoft.authorization/roleassignments/write']);
  assert.equal((await check([narrow])).status, 'ok', 'the rights alone, in any letter case');
});

test('the permissions are read with a GET of the subscription, and of the resource group too when it exists: a role given on the group completes what the subscription gives', async () => {
  const sent = [];
  const request = async (method, url, body) => {
    sent.push([method, url, body]);
    return url === GROUP_URL ? listed(CONTRIBUTOR, ACCESS_ADMINISTRATOR) : listed(CONTRIBUTOR);
  };
  const subscriptionOnly = await azureRightsCheck({ request, subscription: SUB });
  assert.deepEqual(sent, [['GET', SUBSCRIPTION_URL, undefined]]);
  assert.equal(subscriptionOnly.status, 'fail');
  assert.equal(permissionsUrl(SUB), SUBSCRIPTION_URL);
  assert.equal(permissionsUrl(SUB, 'rg-team-foundry'), GROUP_URL);
  assert.equal(permissionsUrl(SUB, 'a b/c'), `https://management.azure.com/subscriptions/${SUB}/resourceGroups/a%20b%2Fc/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`);

  sent.length = 0;
  const withGroup = await azureRightsCheck({ request, subscription: SUB, group: 'rg-team-foundry' });
  assert.deepEqual(sent.map(([, url]) => url), [SUBSCRIPTION_URL, GROUP_URL]);
  assert.equal(withGroup.status, 'ok', 'User Access Administrator on the group is enough to assign the role inside it');
  assert.match(withGroup.detail, /\(read from the roles you hold on the subscription and on the resource group rg-team-foundry; deny assignments/);
});

test('the deployment itself is made on the subscription: a role on the resource group alone does not start it, and the line says so', async () => {
  const request = async (method, url) => (url === GROUP_URL ? listed(OWNER) : listed(READER));
  const result = await azureRightsCheck({ request, subscription: SUB, group: 'rg-team-foundry' });
  assert.equal(result.status, 'fail');
  assert.equal(result.detail.split('\n').length, 1, 'the rights of the group are there');
  assert.match(result.detail, /^Your account cannot start a deployment on this subscription \(Microsoft\.Resources\/deployments\/write\)/);
});

test('a group whose permissions cannot be read leaves the rights of the group undecided: a warning, never a failure, unless the subscription already gives them', async () => {
  const request = async (method, url) => (url === GROUP_URL ? { status: 403, json: {} } : listed(CONTRIBUTOR));
  const undecided = await azureRightsCheck({ request, subscription: SUB, group: 'rg-team-foundry' });
  assert.equal(undecided.status, 'warn');
  assert.match(undecided.detail, /^your permissions on the resource group rg-team-foundry could not be read \(HTTP 403\)/);
  const enough = await azureRightsCheck({ request: async (method, url) => (url === GROUP_URL ? { status: 403, json: {} } : listed(OWNER)), subscription: SUB, group: 'rg-team-foundry' });
  assert.equal(enough.status, 'ok', 'Owner of the subscription holds them on the group too');
});

test('a permission call that is refused, fails or is not understood is a warning that says the run finds the rights itself', async () => {
  const cases = [
    [{ status: 403, json: { error: { code: 'AuthorizationFailed' } } }, 'HTTP 403'],
    [{ status: 404, json: {} }, 'HTTP 404'],
    [{ status: 429, json: {} }, 'HTTP 429'],
    [{ status: 200, json: 'not json' }, 'the answer was not a list of permissions'],
    [{ status: 200, json: { value: 'x' } }, 'the answer was not a list of permissions'],
    [new Error('socket hang up'), 'no answer: socket hang up'],
  ];
  for (const [answer, why] of cases) {
    const result = await azureRightsCheck({ request: answering({ [SUBSCRIPTION_URL]: answer }), subscription: SUB });
    assert.equal(result.status, 'warn', why);
    assert.equal(result.detail, `your permissions on the subscription could not be read (${why}): the rights the deployment needs are then found by the deployment itself, which stops at the first one that is missing`);
    assert.match(result.fix, /View my access/);
    assert.match(result.fix, /Owner, or Contributor and User Access Administrator/);
  }
  const noToken = await azureRightsCheck({ request: async () => { throw Object.assign(new Error('az account get-access-token failed'), { status: 1 }); }, subscription: SUB });
  assert.equal(noToken.status, 'warn');
});

test('a list in pages is read to its end, and a link to another host is not followed: what could not be read makes a missing right a warning, not a failure', async () => {
  const second = 'https://management.azure.com/subscriptions/x/next?page=2';
  const pages = async (method, url) => {
    if (url === SUBSCRIPTION_URL) return { status: 200, json: { value: [CONTRIBUTOR], nextLink: second } };
    if (url === second) return listed(ACCESS_ADMINISTRATOR);
    return { status: 404, json: {} };
  };
  assert.equal((await azureRightsCheck({ request: pages, subscription: SUB })).status, 'ok', 'the second page holds the role that assigns roles');

  const foreign = async () => ({ status: 200, json: { value: [CONTRIBUTOR], nextLink: 'https://elsewhere.example/permissions' } });
  const cut = await azureRightsCheck({ request: foreign, subscription: SUB });
  assert.equal(cut.status, 'warn');
  assert.match(cut.detail, /^your permissions on the subscription could not be read in full \(a link to another address was not followed\)/);
  assert.match(cut.detail, /Your account cannot assign roles/, 'and what is missing from the part that was read is still said');
  assert.equal((await azureRightsCheck({ request: async () => ({ status: 200, json: { value: [OWNER], nextLink: 'https://elsewhere.example/permissions' } }), subscription: SUB })).status, 'ok', 'when what was read is enough, it is enough');

  let asked = 0;
  const endless = async () => { asked += 1; return { status: 200, json: { value: [READER], nextLink: `https://management.azure.com/next/${asked}` } }; };
  const stopped = await azureRightsCheck({ request: endless, subscription: SUB });
  assert.equal(asked, 10, 'the pages are counted');
  assert.equal(stopped.status, 'warn');
});

test('with --what-if nothing is created, but the preview is checked like the deployment: a missing right is a warning that says the preview may stop at it', async () => {
  const result = await check([CONTRIBUTOR], { whatIf: true });
  assert.equal(result.status, 'warn');
  assert.match(result.detail, /^the preview runs the same permission check as the deployment, and may stop at the rights below:\nYour account cannot assign roles on this subscription \(/);
  assert.equal((await check([OWNER], { whatIf: true })).status, 'ok');
});

test('the rights that are missing are those of the scope they are used at', () => {
  const sub = [READER];
  assert.deepEqual(missingRights({ subscription: sub }).map((right) => right.action), NEEDED_RIGHTS.map((right) => right.action));
  assert.deepEqual(missingRights({ subscription: [CONTRIBUTOR, ACCESS_ADMINISTRATOR] }), []);
  assert.deepEqual(missingRights({ subscription: [permission(['Microsoft.Resources/deployments/write'])], group: [OWNER] }), [], 'the deployment starts on the subscription, the rest is inside the group');
  assert.deepEqual(missingRights({ subscription: [OWNER], group: [READER] }).map((right) => right.scope), ['group', 'group', 'group', 'group', 'group'], 'what is used inside the group is read from the group when it is known');
});

test('readPermissions reports what could not be read instead of throwing', async () => {
  assert.deepEqual(await readPermissions(async () => listed(OWNER), SUBSCRIPTION_URL), { permissions: [OWNER] });
  assert.deepEqual(await readPermissions(async () => ({ status: 403, json: {} }), SUBSCRIPTION_URL), { problem: 'HTTP 403' });
  assert.deepEqual(await readPermissions(async () => { throw new Error('boom'); }, SUBSCRIPTION_URL), { problem: 'no answer: boom' });
  assert.deepEqual(await readPermissions(async () => ({ status: 200, json: {} }), SUBSCRIPTION_URL), { problem: 'the answer was not a list of permissions' });
});
