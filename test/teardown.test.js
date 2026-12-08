import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseTeardownArgs, planTeardown, relatedItems, teardown } from '../scripts/teardown.mjs';

const WS = 'aaaaaaaa-1111-4111-8111-111111111111';
const ITEM = 'bbbbbbbb-2222-4222-8222-222222222222';
const APP = 'cccccccc-3333-4333-8333-333333333333';
const SUB = 'dddddddd-4444-4444-8444-444444444444';
const TENANT = 'eeeeeeee-5555-4555-8555-555555555555';
const ME = '9f9f9f9f-9999-4999-8999-99999999999e';
const SOMEONE = '88888888-8888-4888-8888-888888888888';
const SP_CLIENT = 'dddddddd-1010-4010-8010-101010101010';
const SP_OBJECT = 'eeeeeeee-1111-4111-8111-111111111111';
const quiet = () => {};

const fullState = () => ({
  azure: { subscription: SUB, tenantId: TENANT, resourceGroupName: 'rg-x', accountName: 'aif-x', location: 'swedencentral' },
  rayfin: { workspaceId: WS, workspaceCreated: true, itemId: ITEM, itemName: 'ai-capacity-planner' },
  capacityEvents: { clientId: APP, displayName: 'sp-x-capevents', tenantId: TENANT, created: true },
});

test('the options are the ones of the help, the environment is checked, and anything else is refused', () => {
  assert.deepEqual(parseTeardownArgs([]), { environment: 'cuplanner' });
  assert.deepEqual(parseTeardownArgs(['--environment', 'team', '--yes', '--delete-workspace', '--skip-azure', '--skip-entra', '--skip-fabric', '--keep-state']), {
    environment: 'team', yes: true, deleteWorkspace: true, skipAzure: true, skipEntra: true, skipFabric: true, keepState: true,
  });
  assert.throws(() => parseTeardownArgs(['--environment', 'NO']), /3-20 lowercase/);
  assert.throws(() => parseTeardownArgs(['--environment']), /Missing value/);
  assert.throws(() => parseTeardownArgs(['--force']), /Unknown option: --force/);
  assert.throws(() => parseTeardownArgs(['cuplanner']), /Unexpected argument/);
});

test('what is deleted follows from what was recorded, in the order it is deleted, and the workspace only when it was created and asked for', () => {
  const ids = (options) => planTeardown(fullState(), options).map((step) => step.id);
  assert.deepEqual(ids({}), ['fabric-item', 'fabric-related', 'azure', 'entra-capacity-events']);
  assert.deepEqual(ids({ deleteWorkspace: true }), ['fabric-item', 'fabric-related', 'fabric-workspace', 'azure', 'entra-capacity-events']);
  assert.deepEqual(ids({ skipFabric: true, skipEntra: true }), ['azure']);
  assert.deepEqual(ids({ skipAzure: true }), ['fabric-item', 'fabric-related', 'entra-capacity-events']);
  const found = fullState();
  found.rayfin.workspaceCreated = false;
  assert.deepEqual(planTeardown(found, { deleteWorkspace: true }).map((step) => step.id), ['fabric-item', 'fabric-related', 'azure', 'entra-capacity-events'], 'a workspace that was found is never deleted');
  assert.deepEqual(planTeardown({}, {}), []);
  assert.deepEqual(planTeardown({ azure: { subscription: SUB } }, {}), [], 'no resource group recorded, nothing to delete');
  const bare = fullState();
  delete bare.rayfin.itemId;
  assert.deepEqual(planTeardown(bare, {}).map((step) => step.id), ['azure', 'entra-capacity-events'], 'an app that was never deployed has no item to delete');
});

test('only the items Rayfin made for the app are found beside it, over every page', async () => {
  const pages = [
    { status: 200, json: { value: [{ id: ITEM, displayName: 'ai-capacity-planner', type: 'Rayfin' }, { id: APP, displayName: 'ai-capacity-planner', type: 'SQLDatabase' }, { id: SUB, displayName: 'other', type: 'SQLDatabase' }], continuationToken: 'next' } },
    { status: 200, json: { value: [{ id: WS, displayName: 'ai-capacity-planner', type: 'UserDataFunction' }, { id: TENANT, displayName: 'ai-capacity-planner', type: 'SemanticModel' }] } },
  ];
  const found = await relatedItems(async () => pages.shift(), WS, 'ai-capacity-planner', ITEM);
  assert.deepEqual(found.map((item) => item.id), [APP, WS], 'a semantic model with the same name is not touched');
  await assert.rejects(() => relatedItems(async () => ({ status: 403, json: {} }), WS, 'x', ITEM), /Could not list the items of the Fabric workspace \(HTTP 403\)/);
});

// `owners` are the object ids that `ad app owner list` answers for the app registration, `signedIn` is who the CLI is signed in as, and `ownerError` makes that list fail.
function fakes({ tags = { workload: 'ai-capacity-planner', environment: 'cuplanner' }, appName = 'sp-x-capevents', deleted = [], owners = [ME], signedIn = { type: 'user', id: ME }, ownerError } = {}) {
  const azCalls = [];
  const fabricCalls = [];
  const az = (args) => {
    azCalls.push(args.join(' '));
    if (args[0] === 'group' && args[1] === 'show') return { status: 0, stdout: JSON.stringify({ tags }) };
    if (args[0] === 'group' && args[1] === 'delete') return { status: 0, stdout: '' };
    if (args[0] === 'cognitiveservices' && args[2] === 'list-deleted') return { status: 0, stdout: JSON.stringify(deleted) };
    if (args[0] === 'cognitiveservices' && args[2] === 'purge') return { status: 0, stdout: '' };
    if (args[0] === 'account') return { status: 0, stdout: `${{ 'user.type': signedIn.type, 'user.name': signedIn.name }[args[args.indexOf('--query') + 1]] ?? ''}\n` };
    if (args[0] === 'ad' && args[1] === 'signed-in-user') return { status: 0, stdout: `${signedIn.id}\n` };
    if (args[0] === 'ad' && args[1] === 'sp' && args[2] === 'show') return { status: 0, stdout: `${signedIn.id}\n` };
    if (args[0] === 'ad' && args[1] === 'app' && args[2] === 'owner') return ownerError ? { status: 1, stderr: ownerError } : { status: 0, stdout: `${owners.join('\n')}\n` };
    if (args[0] === 'ad' && args[1] === 'app' && args[2] === 'show') return { status: 0, stdout: `${appName}\n` };
    if (args[0] === 'ad' && args[1] === 'app' && args[2] === 'delete') return { status: 0, stdout: '' };
    return { status: 1, stderr: `unexpected: ${args.join(' ')}` };
  };
  const fabricRequest = async (method, route) => {
    fabricCalls.push(`${method} ${route}`);
    if (method === 'GET') return { status: 200, json: { value: [{ id: APP, displayName: 'ai-capacity-planner', type: 'SQLDatabase' }] } };
    return { status: 200, json: {} };
  };
  return { az, azCalls, fabricRequest, fabricCalls };
}

test('without --yes nothing is deleted: the plan is shown and the script stops', async () => {
  const made = fakes();
  const spoken = [];
  const result = await teardown({ environment: 'cuplanner' }, { state: fullState(), log: (line) => spoken.push(line), az: made.az, fabric: made.fabricRequest, tenant: () => TENANT });
  assert.deepEqual(result, { ok: true, results: [], dryRun: true });
  assert.deepEqual([made.azCalls, made.fabricCalls], [[], []]);
  const text = spoken.join('\n');
  assert.match(text, /Rayfin app "ai-capacity-planner"/);
  assert.match(text, /Azure resource group rg-x/);
  assert.match(text, /app registration "sp-x-capevents".*the KQL database itself is not touched/);
  assert.match(text, /was created by the deployment and is kept: add --delete-workspace/);
  assert.match(text, /Nothing was deleted\. Run again with --yes/);
  assert.match((await teardown({ environment: 'cuplanner' }, { state: {}, log: (line) => spoken.push(line) })).ok.toString(), /true/);
  assert.match(spoken.at(-1), /No deployment state was found.*Nothing to remove/);
});

test('with --yes every step runs, the resource group is deleted and the soft-deleted account purged, and the local state is removed only after all of it worked', async () => {
  const made = fakes({ deleted: [{ name: 'aif-x' }] });
  const removed = [];
  const record = mkdtempSync(join(tmpdir(), 'cup-td-'));
  try {
    const recordFile = join(record, '.deployments.json');
    writeFileSync(recordFile, JSON.stringify({ active: 'a', deployments: { a: { fabricItemId: ITEM } } }));
    const result = await teardown({ environment: 'cuplanner', yes: true }, {
      state: fullState(), log: quiet, az: made.az, fabric: made.fabricRequest, tenant: () => TENANT.toUpperCase(), removeState: (environment) => removed.push(environment), rayfinRecord: recordFile,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.results.map((entry) => [entry.id, entry.outcome]), [
      ['fabric-item', 'deleted'], ['fabric-related', 'deleted SQLDatabase'], ['azure', 'deleted and purged'], ['entra-capacity-events', 'deleted'],
    ]);
    assert.deepEqual(made.fabricCalls, [`DELETE /workspaces/${WS}/items/${ITEM}`, `GET /workspaces/${WS}/items`, `DELETE /workspaces/${WS}/items/${APP}`]);
    assert.ok(made.azCalls.includes('group delete --name rg-x --subscription ' + SUB + ' --yes'));
    assert.ok(made.azCalls.some((call) => call.startsWith('cognitiveservices account purge --name aif-x --resource-group rg-x --location swedencentral')));
    assert.deepEqual(removed, ['cuplanner']);
    assert.equal(existsSync(recordFile), false, 'the project record of the deleted app is forgotten');
  } finally { rmSync(record, { recursive: true, force: true }); }
});

test('a workspace the deployment created and the run kept is said to be out of reach once the state is gone', async () => {
  const run = async (options) => {
    const spoken = [];
    const made = fakes();
    await teardown({ environment: 'cuplanner', yes: true, ...options }, { state: fullState(), log: (line) => spoken.push(line), az: made.az, fabric: made.fabricRequest, tenant: () => TENANT, removeState: () => {} });
    return spoken.join('\n');
  };
  assert.match(await run({}), /The Fabric workspace aaaaaaaa-1111-4111-8111-111111111111 was kept\. With the state gone, this script can no longer delete it/);
  assert.doesNotMatch(await run({ deleteWorkspace: true }), /was kept\. With the state gone/, 'a workspace that was deleted needs no such note');
  assert.doesNotMatch(await run({ skipFabric: true }), /was kept\. With the state gone/, 'nor does one that was not touched, since the state stays');
});

test('a removal that took the Azure resources away ends by saying that the Foundry service keeps the data of a deleted project for hours, so a new deployment needs another environment name (D-030)', async () => {
  const sentence = '\nThe Microsoft Foundry service can keep the data of a deleted project for hours, so a new deployment should use another --environment name (for example cuplanner2), not "cuplanner" again.';
  const run = async (options, state = fullState(), made = fakes()) => {
    const spoken = [];
    const result = await teardown({ environment: 'cuplanner', ...options }, { state, log: (line) => spoken.push(line), az: made.az, fabric: made.fabricRequest, tenant: () => TENANT, removeState: () => {} });
    return { spoken, result };
  };
  const done = await run({ yes: true });
  assert.equal(done.result.ok, true);
  assert.equal(done.spoken.at(-1), sentence, 'it is the last thing said');
  assert.equal(done.spoken.filter((line) => line.includes('can keep the data of a deleted project')).length, 1, 'once');
  assert.equal((await run({ yes: true, keepState: true })).spoken.at(-1), sentence, 'whether the state is kept or not');
  assert.equal((await run({ yes: true, skipFabric: true, skipEntra: true })).spoken.at(-1), sentence, 'a removal of the Azure part alone');
  const long = 'a'.repeat(20);
  assert.equal((await run({ yes: true, environment: long }, fullState(), fakes({ tags: { workload: 'ai-capacity-planner', environment: long } }))).spoken.at(-1), sentence.replace('cuplanner2', `${'a'.repeat(19)}2`).replace('"cuplanner"', `"${long}"`), 'a name that is as long as it can be keeps room for the 2');
  const quietly = [
    ['the preview, which deletes nothing', {}],
    ['a removal that left the Azure resources alone', { yes: true, skipAzure: true }],
  ];
  for (const [what, options] of quietly) assert.doesNotMatch((await run(options)).spoken.join('\n'), /can keep the data of a deleted project/, what);
  const foreign = await run({ yes: true }, fullState(), fakes({ tags: { workload: 'other' } }));
  assert.equal(foreign.result.ok, false);
  assert.doesNotMatch(foreign.spoken.join('\n'), /can keep the data of a deleted project/, 'nor a removal that failed: it is not over');
  const noAzure = fullState();
  delete noAzure.azure;
  assert.doesNotMatch((await run({ yes: true }, noAzure)).spoken.join('\n'), /can keep the data of a deleted project/, 'nor one with no Azure resources recorded');
});

test('a resource group that is not tagged as this deployment\'s, or an app registration that was renamed, is not deleted, and the state is kept', async () => {
  const foreign = fakes({ tags: { workload: 'other' } });
  const kept = [];
  const result = await teardown({ environment: 'cuplanner', yes: true }, { state: fullState(), log: quiet, az: foreign.az, fabric: foreign.fabricRequest, tenant: () => TENANT, removeState: (environment) => kept.push(environment) });
  assert.equal(result.ok, false);
  assert.match(result.results.find((entry) => entry.id === 'azure').outcome, /not tagged as this deployment's.*so it is not deleted/);
  assert.equal(foreign.azCalls.some((call) => call.startsWith('group delete')), false);
  assert.deepEqual(kept, [], 'the state is kept so the run can be repeated');

  const renamed = fakes({ appName: 'someone elses app' });
  const second = await teardown({ environment: 'cuplanner', yes: true, skipAzure: true }, { state: fullState(), log: quiet, az: renamed.az, fabric: renamed.fabricRequest, tenant: () => TENANT, removeState: () => {} });
  assert.match(second.results.find((entry) => entry.id === 'entra-capacity-events').outcome, /now called "someone elses app".*not deleted/);
  assert.equal(renamed.azCalls.some((call) => call.includes('app delete')), false);
});

test('the Viewer role of the Capacity Events reader is dropped before its app registration is deleted, and a refusal is said without stopping the teardown', async () => {
  const URI = 'https://abc-123.z1.kusto.fabric.microsoft.com';
  const withDatabase = () => ({ ...fullState(), capacityEvents: { clientId: APP, displayName: 'sp-x-capevents', tenantId: TENANT, queryUri: URI, database: 'Capacity Utilization', created: true } });
  const spoken = [];
  await teardown({ environment: 'cuplanner' }, { state: withDatabase(), log: (line) => spoken.push(line) });
  assert.match(spoken.join('\n'), /app registration "sp-x-capevents".*after its Viewer role on the KQL database "Capacity Utilization" is dropped/);

  const run = async (kusto, extra = {}) => {
    const made = fakes();
    const order = [];
    const az = (args) => { order.push(`az ${args.slice(0, 3).join(' ')}`); return made.az(args); };
    const result = await teardown({ environment: 'cuplanner', yes: true, skipAzure: true, skipFabric: true }, {
      state: withDatabase(), log: quiet, az, tenant: () => TENANT, removeState: () => {}, ...extra,
      kusto: async (request) => { order.push(`kusto ${request.queryUri} ${request.csl}`); return kusto(request); },
    });
    return { result, order };
  };

  const dropped = await run(async () => ({ status: 200 }));
  assert.equal(dropped.result.ok, true);
  assert.equal(dropped.result.results[0].outcome, 'deleted; its Viewer role on the KQL database "Capacity Utilization" was dropped');
  assert.deepEqual(dropped.order, ['az ad app show', `kusto ${URI} .drop database ['Capacity Utilization'] viewers ('aadapp=${APP};${TENANT}')`, 'az ad app delete'], 'the role goes first: afterwards the principal cannot be named');

  const refused = await run(async () => ({ status: 403, text: '' }));
  assert.equal(refused.result.ok, true, 'a role that could not be dropped does not stop the app registration from being deleted');
  assert.match(refused.result.results[0].outcome, /^deleted; its Viewer role .* could not be dropped \(HTTP 403\); an administrator of the database can run:\n {4}\.drop database \['Capacity Utilization'\] viewers/);
  assert.ok(refused.order.includes('az ad app delete'));

  const unreachable = await run(async () => { throw new Error('The KQL database did not answer (ENOTFOUND).'); });
  assert.match(unreachable.result.results[0].outcome, /^deleted; .* could not be dropped \(The KQL database did not answer \(ENOTFOUND\)\.\)/);

  const bare = fakes();
  const kustoCalls = [];
  const plain = await teardown({ environment: 'cuplanner', yes: true, skipAzure: true, skipFabric: true }, { state: fullState(), log: quiet, az: bare.az, tenant: () => TENANT, removeState: () => {}, kusto: async (request) => { kustoCalls.push(request); return { status: 200 }; } });
  assert.equal(plain.results[0].outcome, 'deleted');
  assert.deepEqual(kustoCalls, [], 'a state that does not name the database leaves it alone');
});

test('the app registration of the Capacity Events reader is deleted when the deployment made it or the signed-in principal owns it, and otherwise it is left in place, which is said, while its Viewer role is dropped all the same', async () => {
  const URI = 'https://abc-123.z1.kusto.fabric.microsoft.com';
  const record = (extra, database = true) => ({ ...fullState(), capacityEvents: { clientId: APP, displayName: 'sp-x-capevents', tenantId: TENANT, ...(database ? { queryUri: URI, database: 'Capacity Utilization' } : {}), ...extra } });
  const run = async (extra, setup, database) => {
    const made = fakes(setup);
    const events = [];
    const spoken = [];
    const az = (args) => { events.push(`az ${args.join(' ')}`); return made.az(args); };
    const result = await teardown({ environment: 'cuplanner', yes: true, skipAzure: true, skipFabric: true }, {
      state: record(extra, database), log: (line) => spoken.push(line), az, tenant: () => TENANT, removeState: () => {},
      kusto: async () => { events.push('kusto'); return { status: 200 }; },
    });
    return { result, events, outcome: result.results[0].outcome, spoken: spoken.join('\n') };
  };
  const asked = (events) => events.filter((event) => /owner|signed-in-user|user\.|sp show/.test(event));
  const deleted = (events) => events.some((event) => event.startsWith('az ad app delete'));
  const ROLE = 'its Viewer role on the KQL database "Capacity Utilization" was dropped';
  const LEFT = `left in place, because this deployment did not create the app registration "sp-x-capevents" (client id ${APP}) and the signed-in principal does not own it`;

  const made = await run({ created: true }, { owners: [SOMEONE] });
  assert.equal(made.outcome, `deleted; ${ROLE}`, 'what the deployment made is deleted');
  assert.deepEqual(asked(made.events), [], 'and nobody is asked who owns it');
  assert.deepEqual(made.events, [`az ad app show --id ${APP} --query displayName -o tsv`, 'kusto', `az ad app delete --id ${APP}`], 'the Viewer role goes first');

  const mine = await run({ created: false }, { owners: [SOMEONE, ME.toUpperCase()] });
  assert.equal(mine.outcome, `deleted; ${ROLE}`, 'an app registration that was there is deleted while the signed-in user still owns it');
  assert.deepEqual(mine.events.slice(1), ['kusto', 'az account show --query user.type -o tsv', 'az ad signed-in-user show --query id -o tsv', `az ad app owner list --id ${APP} --query [].id -o tsv`, `az ad app delete --id ${APP}`], 'the Viewer role is dropped first, then the owners are read, then it is deleted');

  const theirs = await run({ created: false }, { owners: [SOMEONE] });
  assert.equal(theirs.result.ok, true, 'leaving it in place is not a failure');
  assert.equal(theirs.outcome, `${LEFT}; ${ROLE}`);
  assert.match(theirs.spoken, new RegExp(`^  ${LEFT.replace(/[()]/g, '\\$&')}; ${ROLE}$`, 'm'), 'it is said, with its name and its client id');
  assert.equal(deleted(theirs.events), false);
  assert.ok(theirs.events.includes('kusto'), 'the Viewer role of the reader is still dropped');

  assert.equal((await run({}, { owners: [ME] })).outcome, `deleted; ${ROLE}`, 'a record without the flag is decided by who owns it: deleted');
  assert.equal((await run({}, { owners: [SOMEONE] })).outcome, `${LEFT}; ${ROLE}`, 'and left in place');
  assert.equal((await run({}, { owners: [] })).outcome, `${LEFT}; ${ROLE}`, 'an app registration with no owner is not the signed-in principal\'s');

  const noDatabase = await run({ created: false }, { owners: [SOMEONE] }, false);
  assert.equal(noDatabase.outcome, LEFT, 'a state that does not name the database has no Viewer role to drop');
  assert.equal(noDatabase.events.includes('kusto'), false);

  const principal = { type: 'servicePrincipal', name: SP_CLIENT, id: SP_OBJECT };
  const byPrincipal = await run({ created: false }, { owners: [SP_OBJECT], signedIn: principal });
  assert.equal(byPrincipal.outcome, `deleted; ${ROLE}`);
  assert.deepEqual(asked(byPrincipal.events), ['az account show --query user.type -o tsv', 'az account show --query user.name -o tsv', `az ad sp show --id ${SP_CLIENT} --query id -o tsv`, `az ad app owner list --id ${APP} --query [].id -o tsv`], 'a service principal is known by its own object id, and the user is never asked for');
  assert.match((await run({ created: false }, { owners: [ME], signedIn: principal })).outcome, /^left in place, because this deployment did not create/, 'an app registration that a person owns is not the service principal\'s');

  const unreadable = await run({ created: false }, { ownerError: 'ERROR: Insufficient privileges to complete the operation.' });
  assert.equal(unreadable.result.ok, false, 'when it cannot tell, the step fails and the teardown can be run again');
  assert.equal(unreadable.outcome, `Could not tell whether the signed-in principal owns the app registration "sp-x-capevents" (client id ${APP}), so it is not deleted (ERROR: Insufficient privileges to complete the operation.); ${ROLE}`);
  assert.equal(deleted(unreadable.events), false);
});

test('a sign-in that moved to another tenant stops the teardown before anything is mistaken for gone', async () => {
  const made = fakes();
  await assert.rejects(() => teardown({ environment: 'cuplanner', yes: true }, { state: fullState(), log: quiet, az: made.az, fabric: made.fabricRequest, tenant: () => 'ffffffff-6666-4666-8666-666666666666' }), /signed in to the tenant ffffffff.*belongs to the tenant eeeeeeee/s);
  assert.deepEqual([made.azCalls, made.fabricCalls], [[], []]);

  let calls = 0;
  const spoken = [];
  const moving = fakes();
  const result = await teardown({ environment: 'cuplanner', yes: true }, {
    state: fullState(), log: (line) => spoken.push(line), az: moving.az, fabric: moving.fabricRequest, tenant: () => { calls += 1; return calls < 3 ? TENANT : 'ffffffff-6666-4666-8666-666666666666'; }, removeState: () => {},
  });
  assert.equal(result.ok, false);
  assert.ok(result.results.length < 4, 'the steps after the change were not run');
  assert.match(spoken.join('\n'), /The steps after it were not run\./);
});

test('--keep-state and the --skip options keep the local state, which holds the only copy of the reader\'s secret', async () => {
  const made = fakes();
  const removed = [];
  const run = (options) => teardown({ environment: 'cuplanner', yes: true, ...options }, { state: fullState(), log: quiet, az: made.az, fabric: made.fabricRequest, tenant: () => TENANT, removeState: (environment) => removed.push(environment), rayfinRecord: join(tmpdir(), 'cup-no-such-record.json') });
  await run({ keepState: true });
  await run({ skipEntra: true });
  assert.deepEqual(removed, []);
  await run({});
  assert.deepEqual(removed, ['cuplanner']);
});
