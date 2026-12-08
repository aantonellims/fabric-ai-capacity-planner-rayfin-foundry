import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CAPACITY_EVENTS_SECRETS, DEFAULT_DATABASE, RENEW_BEFORE_DAYS, SECRET_DAYS, SETTLE_SECONDS, acceleratorRegionCheck, capacityEventsProblems, connectCapacityEvents, daysLeft, ensureReaderApp, isViewer,
  kustoManagement, needsNewSecret, principalsQuery, viewerCommand,
} from '../scripts/lib/capacity-events.mjs';
import { DEFAULT_CAPACITY, DEFAULT_MODEL, MIN_CAPACITY, MODEL_VERSIONS, deploymentNameFor, movesToAnotherDeployment, versionOf } from '../scripts/lib/model.mjs';
import { nameProblems } from '../scripts/lib/names.mjs';

const TENANT = '66666666-6666-4666-8666-666666666666';
const APP = 'aaaaaaaa-7777-4777-8777-777777777777';
const ME = '9f9f9f9f-9999-4999-8999-99999999999e';
const SOMEONE = '88888888-8888-4888-8888-888888888888';
const OTHER_APP = 'bbbbbbbb-8888-4888-8888-888888888888';
const GONE_APP = 'cccccccc-9999-4999-8999-999999999999';
const SP_CLIENT = 'dddddddd-1010-4010-8010-101010101010';
const SP_OBJECT = 'eeeeeeee-1111-4111-8111-111111111111';
const URI = 'https://abc-123.z1.kusto.fabric.microsoft.com';
const quiet = () => {};
const DAY = 86_400_000;

test('the accelerator is named by the query address of a Fabric KQL database, and the database defaults to Capacity Utilization', () => {
  assert.deepEqual(capacityEventsProblems({}), []);
  assert.deepEqual(capacityEventsProblems({ capacityEventsUri: URI }), []);
  assert.deepEqual(capacityEventsProblems({ capacityEventsUri: `${URI}/`, capacityEventsDatabase: 'Capacity Utilization' }), []);
  assert.equal(DEFAULT_DATABASE, 'Capacity Utilization');
  assert.match(capacityEventsProblems({ capacityEventsDatabase: 'x' })[0], /needs --capacity-events-uri/);
  for (const uri of ['http://abc.kusto.fabric.microsoft.com', 'https://abc.kusto.windows.net', `${URI}/path`, 'https://evil.example/.kusto.fabric.microsoft.com', 'https://kusto.fabric.microsoft.com']) {
    assert.match(capacityEventsProblems({ capacityEventsUri: uri }).join(), /not the query address of a Fabric KQL database/, uri);
  }
  assert.match(capacityEventsProblems({ capacityEventsUri: URI, capacityEventsDatabase: "bad'name" }).join(), /is not a database name/);
});

test('the accelerator receives the operation events of the capacities in the region of its own workspace only: the check says which regions the app serves, and what has to hold', () => {
  const one = acceleratorRegionCheck([{ id: 'c1', name: 'Cap One', region: 'West Europe' }, { id: 'c2', name: 'Cap Two', region: 'west europe' }]);
  assert.equal(one.status, 'ok');
  assert.equal(one.detail, 'the capacities the app serves are in West Europe: the workspace of the accelerator has to be on a capacity in the same region');
  assert.equal(one.fix, undefined);
  const two = acceleratorRegionCheck([{ id: 'c1', name: 'Cap One', region: 'West Europe' }, { id: 'c2', name: 'Cap Two', region: 'France Central' }, { id: 'c3', name: 'Cap Three', region: 'France Central' }]);
  assert.equal(two.status, 'warn');
  assert.equal(two.detail, 'the capacities the app serves are in 2 regions: Cap One (West Europe), Cap Two and Cap Three (France Central)');
  assert.match(two.fix, /^The workspace of the accelerator has to be on a capacity in the same region as the capacities it watches: Fabric refuses the operation events of a capacity in another region \("Cross-region is not supported for Microsoft\.Fabric\.CapacityOperationEvents"\)\. One accelerator serves one region: the events of the capacities of the other regions do not reach it\.$/);
  assert.equal(acceleratorRegionCheck([]), undefined, 'nothing is said when no capacity of the app is known');
  assert.equal(acceleratorRegionCheck([{ id: 'c1' }, { id: 'c2', name: 'x' }]), undefined, 'nor when no region is readable');
  assert.equal(acceleratorRegionCheck(undefined), undefined);
});

test('the command gives the principal the Viewer role on one database and nothing else, and the name cannot break out of the command', () => {
  assert.equal(viewerCommand({ database: 'Capacity Utilization', clientId: APP, tenantId: TENANT }), `.add database ['Capacity Utilization'] viewers ('aadapp=${APP};${TENANT}') 'AI Capacity Planner capacity events reader'`);
  assert.throws(() => viewerCommand({ database: "x'] viewers ('evil", clientId: APP, tenantId: TENANT }), /cannot be put in a KQL command/);
  assert.equal(principalsQuery('Capacity Utilization'), ".show database ['Capacity Utilization'] principals");
  const answer = { Tables: [{ Rows: [['Database Capacity Utilization Viewer', `aadapp=${APP.toUpperCase()};${TENANT}`]] }] };
  assert.equal(isViewer(answer, APP), true, 'the client id is matched whatever its letter case');
  assert.equal(isViewer({ Tables: [{ Rows: [['Database X Admin', `aadapp=${APP}`]] }] }, APP), false, 'an admin is not a viewer');
  assert.equal(isViewer({ Tables: [{ Rows: [['Database X Viewer', 'aaduser=someone']] }] }, APP), false);
  assert.equal(isViewer(undefined, APP), false);
});

test('the control command is sent to the database that was named, with the token of the person, and its answer is read', async () => {
  const seen = [];
  const request = async (url, init) => { seen.push({ url, init }); return { status: 200, text: async () => JSON.stringify({ Tables: [] }) }; };
  const answer = await kustoManagement({ queryUri: `${URI}/`, database: 'Capacity Utilization', csl: '.show version', token: 'tok', request });
  assert.equal(seen[0].url, `${URI}/v1/rest/mgmt`);
  assert.equal(seen[0].init.headers.Authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(seen[0].init.body), { db: 'Capacity Utilization', csl: '.show version' });
  assert.equal(answer.status, 200);
  const odd = await kustoManagement({ queryUri: URI, database: 'd', csl: 'c', token: 't', request: async () => ({ status: 500, text: async () => 'not json '.repeat(100) }) });
  assert.equal(odd.json, undefined);
  assert.equal(odd.text.length, 400, 'an answer that is not JSON is kept short for the message');
});

test('a control command is sent again when the connection drops, and the failure says what dropped when it does not clear', async () => {
  const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  const waits = [];
  const script = [dropped(), async () => ({ status: 200, text: async () => '{}' })];
  const request = async () => { const next = script.shift(); if (next instanceof Error) throw next; return next(); };
  const answer = await kustoManagement({ queryUri: URI, database: 'd', csl: 'c', token: 't', request, wait: async (ms) => { waits.push(ms); } });
  assert.equal(answer.status, 200);
  assert.deepEqual(waits, [2000]);
  await assert.rejects(kustoManagement({ queryUri: URI, database: 'd', csl: 'c', token: 't', request: async () => { throw dropped(); }, wait: async () => {} }), /The KQL database did not answer \(ECONNRESET\)/);
});

test('a secret is renewed when it is missing or ends within two weeks, and its days are counted from today', () => {
  const now = Date.parse('2027-01-01T00:00:00Z');
  const ends = (days) => new Date(now + days * DAY).toISOString().slice(0, 10);
  assert.equal(daysLeft(ends(30), now), 30);
  assert.equal(daysLeft(undefined, now), undefined);
  assert.equal(needsNewSecret(undefined, now), true);
  assert.equal(needsNewSecret({ clientSecret: 's' }, now), true, 'a secret with no known end is renewed');
  assert.equal(needsNewSecret({ clientSecret: 's', secretExpires: ends(RENEW_BEFORE_DAYS - 1) }, now), true);
  assert.equal(needsNewSecret({ clientSecret: 's', secretExpires: ends(RENEW_BEFORE_DAYS + 1) }, now), false);
  assert.equal(SECRET_DAYS, 90);
});

// A runner for az that answers from what exists in the tenant, the way az does: `ad sp show` fails (it does not answer empty) for a principal that is not there, and what was
// created a moment ago can be missing for a few more lookups (Entra replicates). `spCreateFailures` makes `ad sp create` fail that many times with "does not exist".
// The app registrations that carry the name are APP (when `appExists`, owned by `owners`) and `others` ([{ appId, owners }], made by other people); `signedIn` is who the CLI is signed in
// as; `appVisibleAfter` makes the lookups of APP by its id come back empty that many times; `ownerFailures` and `ownerAddFailures` make `ad app owner list` and `ad app owner add` fail that
// many times with "does not exist", `ownerAddError` makes the latter fail with that message. An app registration that `ad app create` makes has no owner (seen live), and `ad app owner add`
// adds one.
function azFake({
  appExists = false, spExists = false, spCreateFailures = 0, spVisibleAfter = 0, spCreateError, spCreated = '2026-12-31T23:59:30Z',
  owners = [ME], others = [], signedIn = { type: 'user', id: ME }, appVisibleAfter = 0, ownerFailures = 0, ownerError, ownerAddFailures = 0, ownerAddError,
} = {}) {
  const calls = [];
  const state = { sp: spExists, failures: spCreateFailures, shows: 0, lookups: 0, ownerFailures, ownerAddFailures };
  const apps = new Map(others.map((other) => [other.appId, other.owners]));
  if (appExists) apps.set(APP, owners);
  const failure = (detail) => Object.assign(new Error(`az ad failed (exit 3).\n${detail}`), { detail });
  const flag = (args, name) => args[args.indexOf(name) + 1];
  const answer = (args, options) => {
    calls.push(args.join(' '));
    if (args[0] === 'account') return { 'user.type': signedIn.type, 'user.name': signedIn.name }[flag(args, '--query')] ?? TENANT;
    if (args[0] === 'ad' && args[1] === 'signed-in-user') return signedIn.id;
    if (args[0] === 'ad' && args[1] === 'app' && args[2] === 'list') {
      const byId = /^appId eq '(.*)'$/.exec(flag(args, '--filter'))?.[1];
      if (!byId) return [...apps.keys()].join('\n');
      state.lookups += 1;
      return apps.has(byId) && state.lookups > appVisibleAfter ? byId : '';
    }
    if (args[0] === 'ad' && args[1] === 'app' && args[2] === 'create') { apps.set(APP, []); return APP; }
    if (args[0] === 'ad' && args[1] === 'app' && args[2] === 'owner' && args[3] === 'list') {
      if (ownerError) throw failure(ownerError);
      if (state.ownerFailures > 0) { state.ownerFailures -= 1; throw failure(`ERROR: Resource '${flag(args, '--id')}' does not exist or one of its queried reference-property objects are not present.`); }
      return (apps.get(flag(args, '--id')) ?? []).join('\n');
    }
    if (args[0] === 'ad' && args[1] === 'sp' && args[2] === 'show' && flag(args, '--id') !== APP) return signedIn.id;
    if (args[0] === 'ad' && args[1] === 'sp' && args[2] === 'show' && args.includes('createdDateTime')) return state.sp ? spCreated : '';
    if (args[0] === 'ad' && args[1] === 'sp' && args[2] === 'show') {
      state.shows += 1;
      if (state.sp && state.shows > spVisibleAfter) return 'object-1';
      if (options?.allowFailure) return '';
      throw failure(`ERROR: Resource '${APP}' does not exist or one of its queried reference-property objects are not present.`);
    }
    if (args[0] === 'ad' && args[1] === 'app' && args[2] === 'credential') return 'a-new-secret';
    return '';
  };
  const run = {
    az: (args) => {
      calls.push(args.join(' '));
      if (args[1] === 'sp' && args[2] === 'create') {
        if (spCreateError) throw failure(spCreateError);
        if (state.failures > 0) { state.failures -= 1; throw failure(`ERROR: Resource '${APP}' does not exist or one of its queried reference-property objects are not present.`); }
        state.sp = true;
      }
      if (args[1] === 'app' && args[2] === 'owner' && args[3] === 'add') {
        if (ownerAddError) throw failure(ownerAddError);
        if (state.ownerAddFailures > 0) { state.ownerAddFailures -= 1; throw failure(`ERROR: Resource '${flag(args, '--id')}' does not exist or one of its queried reference-property objects are not present.`); }
        apps.set(flag(args, '--id'), [...(apps.get(flag(args, '--id')) ?? []), flag(args, '--owner-object-id')]);
      }
    },
    azJson: () => ({}),
    azTsv: answer,
  };
  return { calls, run };
}

test('the reader is an app registration that is created once, found again by the id that was recorded, and given a secret only when there is none to use', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const first = azFake();
  const created = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: first.run, say: quiet, now });
  assert.deepEqual(created, { displayName: 'sp-x-capevents', tenantId: TENANT, clientId: APP, objectId: 'object-1', clientSecret: 'a-new-secret', secretExpires: '2027-04-01', principalCreated: '2026-12-31T23:59:30Z', created: true });
  assert.ok(first.calls.some((call) => call.startsWith('ad app create --display-name sp-x-capevents --sign-in-audience AzureADMyOrg')));
  assert.ok(first.calls.some((call) => call.startsWith('ad sp create --id')));
  assert.match(first.calls.find((call) => call.includes('credential reset')), /--append .*--end-date 2027-04-01/, 'a new secret is added beside the others, never replacing them');

  const again = azFake({ appExists: true, spExists: true });
  const kept = ensureReaderApp({ displayName: 'sp-x-capevents' }, { clientId: APP, clientSecret: 'kept', secretExpires: '2027-03-01', created: true }, { run: again.run, say: quiet, now });
  assert.equal(kept.clientSecret, 'kept');
  assert.equal(kept.created, true, 'a rerun does not forget that the deployment made the app registration');
  assert.equal(again.calls.some((call) => call.includes('app create') || call.includes('credential reset') || call.includes('sp create')), false, 'nothing is created again');

  const adopted = azFake({ appExists: true, spExists: true });
  assert.equal(ensureReaderApp({ displayName: 'sp-x-capevents' }, { clientId: APP, clientSecret: 'kept', secretExpires: '2027-03-01', created: false }, { run: adopted.run, say: quiet, now }).created, false, 'nor that it used one that was there');
  const older = azFake({ appExists: true, spExists: true });
  assert.equal(ensureReaderApp({ displayName: 'sp-x-capevents' }, { clientId: APP, clientSecret: 'kept', secretExpires: '2027-03-01' }, { run: older.run, say: quiet, now }).created, false, 'a record without the flag says nothing about who made it');

  const lapsed = azFake({ appExists: true, spExists: true });
  const renewed = ensureReaderApp({ displayName: 'sp-x-capevents' }, { clientId: APP, clientSecret: 'old', secretExpires: '2027-01-05', created: true }, { run: lapsed.run, say: quiet, now });
  assert.equal(renewed.clientSecret, 'a-new-secret', 'a secret that ends in days is replaced');
  const other = azFake({ appExists: true, spExists: true });
  assert.equal(ensureReaderApp({ displayName: 'sp-x-capevents' }, { clientId: 'someone-else', clientSecret: 'not-mine', secretExpires: '2027-03-01' }, { run: other.run, say: quiet, now, wait: () => {} }).clientSecret, 'a-new-secret', 'the secret of another app is never reused');
});

test('an app registration that was recorded is looked up by its id and never by its name, and one that is gone is made again, whoever owns the other apps of that name', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const recorded = { clientId: APP, displayName: 'sp-x-capevents', clientSecret: 'kept', secretExpires: '2027-03-01', created: true };
  const askedWho = (call) => /owner|signed-in-user|user\.type/.test(call);

  const there = azFake({ appExists: true, spExists: true, others: [{ appId: OTHER_APP, owners: [SOMEONE] }] });
  const found = ensureReaderApp({ displayName: 'sp-x-capevents' }, recorded, { run: there.run, say: quiet, now });
  assert.deepEqual([found.clientId, found.created, found.clientSecret], [APP, true, 'kept']);
  assert.ok(there.calls.some((call) => call.startsWith(`ad app list --filter appId eq '${APP}'`)), 'it is looked up by its id');
  assert.equal(there.calls.some((call) => call.includes('displayName eq')), false, 'the name is never searched: anybody can register an app registration with it');
  assert.equal(there.calls.some(askedWho), false, 'and nobody is asked who owns it: the record is the deployment\'s own');
  assert.equal(there.calls.some((call) => call.includes('app create')), false);

  const waits = [];
  const lagging = azFake({ appExists: true, spExists: true, appVisibleAfter: 1 });
  const same = ensureReaderApp({ displayName: 'sp-x-capevents' }, recorded, { run: lagging.run, say: quiet, now, wait: (ms) => waits.push(ms) });
  assert.deepEqual([same.clientId, same.created], [APP, true], 'an app registration that a replica does not know yet is not made again');
  assert.equal(waits.length, 1, 'the lookup was asked again');
  assert.equal(lagging.calls.some((call) => call.includes('app create')), false);

  const gone = azFake({ others: [{ appId: OTHER_APP, owners: [ME] }] });
  const made = ensureReaderApp({ displayName: 'sp-y-capevents' }, { ...recorded, clientId: GONE_APP }, { run: gone.run, say: quiet, now, wait: () => {} });
  assert.deepEqual([made.clientId, made.created, made.clientSecret, made.displayName], [APP, true, 'a-new-secret', 'sp-y-capevents'], 'a new app registration is made with the name that is asked for now, and the secret of the old one is not used');
  assert.ok(gone.calls.some((call) => call.startsWith('ad app create --display-name sp-y-capevents')));
  assert.ok(gone.calls.filter((call) => call.startsWith(`ad app list --filter appId eq '${GONE_APP}'`)).length > 1, 'it asked again before it took the app registration for gone');
  assert.equal(gone.calls.some((call) => call.includes('displayName eq') || call.includes('owner list')), false, 'the other app registration of that name, even one that the signed-in user owns, is not looked at');
  assert.ok(gone.calls.includes(`ad app owner add --id ${APP} --owner-object-id ${ME}`), 'the new app registration gets its owner, like any other that is made');

  const renamed = azFake({ appExists: true, spExists: true });
  assert.equal(ensureReaderApp({ displayName: 'sp-y-capevents' }, recorded, { run: renamed.run, say: quiet, now }).displayName, 'sp-x-capevents', 'an app registration that is recorded keeps its name: the one asked for now would not be its name');
});

test('with nothing recorded, an app registration of that name is made when there is none, and an existing one is used only when the signed-in user owns it, and it is said', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const spoken = [];
  const say = (line) => spoken.push(line);

  const none = azFake();
  const made = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: none.run, say, now });
  assert.deepEqual([made.clientId, made.created], [APP, true]);
  assert.ok(none.calls.some((call) => call.startsWith("ad app list --filter displayName eq 'sp-x-capevents' --query [].appId")), 'the apps of that name are listed');
  assert.equal(none.calls.some((call) => call.includes('owner list')), false, 'an app registration that was made a moment ago is not asked who owns it: Entra may not know it yet');
  assert.equal(spoken.some((line) => line.includes('that you own')), false);

  const mine = azFake({ appExists: true, spExists: true, owners: [SOMEONE, ME.toUpperCase()] });
  const used = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: mine.run, say, now });
  assert.deepEqual([used.clientId, used.created, used.clientSecret], [APP, false, 'a-new-secret']);
  assert.ok(spoken.includes(`Using the app registration "sp-x-capevents" (client id ${APP}) that you own.`), 'it says that it uses an app registration that was already there');
  assert.ok(mine.calls.includes('ad signed-in-user show --query id'));
  assert.ok(mine.calls.includes(`ad app owner list --id ${APP} --query [].id`));
  assert.equal(mine.calls.some((call) => call.includes('app create') || call.includes('owner add')), false, 'an app registration that was there is not made again and gets no owner');
  assert.match(mine.calls.find((call) => call.includes('credential reset')), /--append /, 'a secret is added beside the others, as for one that the run made');
});

test('an app registration of that name that the signed-in user does not own is not used: one error, and no secret, no principal and no role for it', async () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const untouched = (calls) => calls.filter((call) => /credential|sp create|sp show|app create|owner add/.test(call));

  for (const owners of [[SOMEONE], []]) {
    const strange = azFake({ appExists: true, spExists: true, owners });
    assert.throws(() => ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: strange.run, say: quiet, now, wait: () => {} }), (error) => {
      assert.match(error.message, new RegExp(`^An app registration called "sp-x-capevents" already exists in this tenant \\(client id ${APP}\\)\\. This deployment did not create it and you are not its owner, so it will not use it`));
      assert.match(error.message, /--service-principal <name> \(or use another --environment, which changes the default name sp-<environment>-capevents\), or have the owner of that app registration remove it, or become one of its owners/);
      return true;
    });
    assert.deepEqual(untouched(strange.calls), [], 'nothing was added to it, no principal was made for it, and no other one was made');
  }

  const several = azFake({ appExists: true, owners: [SOMEONE], others: [{ appId: OTHER_APP, owners: [] }] });
  assert.throws(() => ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: several.run, say: quiet, now, wait: () => {} }), (error) => {
    assert.match(error.message, new RegExp(`^App registrations called "sp-x-capevents" already exist in this tenant \\(client ids ${OTHER_APP}, ${APP}\\)\\. This deployment did not create them and you do not own any of them`));
    return true;
  });
  assert.deepEqual(untouched(several.calls), []);

  const database = azFake({ appExists: true, spExists: true, owners: [SOMEONE] });
  const commands = [];
  await assert.rejects(() => connectCapacityEvents({ queryUri: URI, database: 'Capacity Utilization', displayName: 'sp-x-capevents' }, {}, {
    token: () => 't', log: quiet, kusto: async (csl) => { commands.push(csl); return { status: 200 }; },
    ensureReaderApp: (app, previous) => ensureReaderApp(app, previous, { run: database.run, say: quiet, now, wait: () => {} }),
  }), /you are not its owner/);
  assert.deepEqual(commands, [], 'the KQL database is not asked to give the Viewer role to it');
});

test('when several app registrations carry the name, the one that the signed-in user owns is used, and owning several of them is ambiguous', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const spoken = [];
  const one = azFake({ appExists: true, spExists: true, owners: [ME], others: [{ appId: OTHER_APP, owners: [SOMEONE] }] });
  const used = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: one.run, say: (line) => spoken.push(line), now });
  assert.deepEqual([used.clientId, used.created], [APP, false]);
  assert.ok(one.calls.includes(`ad app owner list --id ${OTHER_APP} --query [].id`), 'each of them was asked who owns it');
  assert.ok(spoken.includes(`Using the app registration "sp-x-capevents" (client id ${APP}) that you own.`));

  const both = azFake({ appExists: true, spExists: true, owners: [ME], others: [{ appId: OTHER_APP, owners: [SOMEONE, ME] }] });
  assert.throws(() => ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: both.run, say: quiet, now }), (error) => {
    assert.match(error.message, new RegExp(`^You own 2 app registrations called "sp-x-capevents" \\(client ids ${OTHER_APP}, ${APP}\\), so the name is ambiguous: the deployment cannot tell which one to use\\. Delete the ones you do not need in Microsoft Entra, or give the reader another name with --service-principal`));
    return true;
  });
  assert.equal(both.calls.some((call) => /credential|sp create|sp show|app create|owner add/.test(call)), false, 'nothing was added to either, and neither got an owner');
});

test('a service principal that is signed in is told apart from a user: its own object id decides who owns the app registration', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const principal = { type: 'servicePrincipal', name: SP_CLIENT, id: SP_OBJECT };
  const owned = azFake({ appExists: true, spExists: true, owners: [SP_OBJECT], signedIn: principal });
  const used = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: owned.run, say: quiet, now });
  assert.deepEqual([used.clientId, used.created], [APP, false]);
  const identity = (call) => call.includes('user.') || call.includes('signed-in-user') || call.includes(`--id ${SP_CLIENT}`);
  assert.deepEqual(owned.calls.filter(identity), ['account show --query user.type', 'account show --query user.name', `ad sp show --id ${SP_CLIENT} --query id`], 'the principal is named by the client id the CLI is signed in with, and the user is never asked for');

  const theirs = azFake({ appExists: true, spExists: true, owners: [ME], signedIn: principal });
  assert.throws(() => ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: theirs.run, say: quiet, now }), /you are not its owner/);
});

test('the owners of an app registration are asked again when Entra cannot answer yet, and a refusal is reported at once', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const waits = [];
  const lagging = azFake({ appExists: true, spExists: true, ownerFailures: 2 });
  assert.equal(ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: lagging.run, say: quiet, now, wait: (ms) => waits.push(ms) }).clientId, APP);
  assert.equal(waits.length, 2);

  const refused = azFake({ appExists: true, spExists: true, ownerError: 'ERROR: Insufficient privileges to complete the operation.' });
  assert.throws(() => ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: refused.run, say: quiet, now, wait: () => { throw new Error('must not wait'); } }), /az ad failed/);
  assert.equal(refused.calls.some((call) => /credential|sp create|app create/.test(call)), false);
});

test('the signed-in principal is made an owner of the app registration that the deployment creates, before a principal or a secret is made, and a later run with no record then uses it', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const CREATE = 'ad app create --display-name sp-x-capevents --sign-in-audience AzureADMyOrg --query appId';
  const trace = (calls) => calls.filter((call) => /^ad app (create|owner)|signed-in-user|^account show --query user/.test(call) || call.includes(`--id ${SP_CLIENT}`));
  const at = (calls, needle) => calls.findIndex((call) => call.includes(needle));
  const spoken = [];
  const say = (line) => spoken.push(line);

  const user = azFake();
  const made = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: user.run, say, now });
  assert.equal(made.created, true);
  assert.deepEqual(trace(user.calls), ['account show --query user.type', 'ad signed-in-user show --query id', CREATE, `ad app owner add --id ${APP} --owner-object-id ${ME}`],
    'who is signed in is read before anything is made, so that a sign-in that cannot be read leaves no app registration behind; then it is made, and right after it the owner is added');
  assert.ok(at(user.calls, 'owner add') < at(user.calls, 'sp create') && at(user.calls, 'owner add') < at(user.calls, 'credential reset'), 'and before a principal or a secret is made for it');
  assert.ok(spoken.includes('Making you an owner of "sp-x-capevents", so that a later run with no record of it can use it...'), 'and it is said');

  // The documented way to update: a run with no state.json finds the app registration by its name, and uses it because its owner is the one who signs in.
  const later = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: user.run, say, now });
  assert.deepEqual([later.clientId, later.created], [APP, false]);
  assert.ok(spoken.includes(`Using the app registration "sp-x-capevents" (client id ${APP}) that you own.`));
  assert.equal(user.calls.filter((call) => call.startsWith('ad app owner add')).length, 1, 'an app registration that was there gets no owner');

  const principal = { type: 'servicePrincipal', name: SP_CLIENT, id: SP_OBJECT };
  const byPrincipal = azFake({ signedIn: principal });
  assert.equal(ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: byPrincipal.run, say: quiet, now }).created, true);
  assert.deepEqual(trace(byPrincipal.calls), ['account show --query user.type', 'account show --query user.name', `ad sp show --id ${SP_CLIENT} --query id`, CREATE, `ad app owner add --id ${APP} --owner-object-id ${SP_OBJECT}`],
    'a service principal is added by its own object id, and the user is never asked for');
  assert.equal(ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: byPrincipal.run, say: quiet, now }).created, false, 'and a later run uses the app registration it made');
});

test('making the signed-in principal an owner is asked again while Entra does not know the new app registration yet, an owner that is already one is not an error, and any other refusal stops the run before a secret is made', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const added = (calls) => calls.filter((call) => call.startsWith('ad app owner add'));
  const noSecret = (calls) => calls.filter((call) => /credential|sp create|sp show/.test(call));

  const waits = [];
  const lagging = azFake({ ownerAddFailures: 2 });
  const made = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: lagging.run, say: quiet, now, wait: (ms) => waits.push(ms) });
  assert.deepEqual([made.clientId, made.created, made.clientSecret], [APP, true, 'a-new-secret']);
  assert.equal(added(lagging.calls).length, 3, 'it was asked again until Entra knew the app registration');
  assert.deepEqual(waits, [2000, 4000]);

  const already = azFake({ ownerAddError: "ERROR: One or more added object references already exist for the following modified properties: 'owners'." });
  const kept = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: already.run, say: quiet, now, wait: () => { throw new Error('must not wait'); } });
  assert.deepEqual([kept.created, kept.clientSecret], [true, 'a-new-secret'], 'an owner that already is one is not an error: the run goes on');
  assert.equal(added(already.calls).length, 1);

  const refused = azFake({ ownerAddError: 'ERROR: Insufficient privileges to complete the operation.' });
  assert.throws(() => ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: refused.run, say: quiet, now, wait: () => { throw new Error('must not wait'); } }), (error) => {
    assert.match(error.message, new RegExp(`^Making you an owner of the app registration "sp-x-capevents" \\(client id ${APP}\\) failed, so the run stops before a secret is added to it: ERROR: Insufficient privileges to complete the operation\\.\\n`));
    assert.match(error.message, new RegExp(`The app registration was made and you do not own it, so a later run will not use it\\. Delete it in Microsoft Entra, or have a directory administrator add you as its owner \\(az ad app owner add --id ${APP} --owner-object-id ${ME}\\), then run the deployment again\\.$`));
    return true;
  });
  assert.equal(added(refused.calls).length, 1, 'a refusal that will not change is not asked again');
  assert.deepEqual(noSecret(refused.calls), [], 'and no principal and no secret were made for it');

  const unknown = azFake({ ownerAddError: "ERROR: Resource 'x' does not exist or one of its queried reference-property objects are not present." });
  assert.throws(() => ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: unknown.run, say: quiet, now, wait: () => {} }), /Making you an owner of the app registration .* failed, so the run stops before a secret is added to it: ERROR: Resource 'x' does not exist/);
  assert.equal(added(unknown.calls).length, 10, 'a lag that does not clear is given ten attempts');
  assert.deepEqual(noSecret(unknown.calls), []);
});

test('no owner is added to an app registration that was there: one that is used because the signed-in principal owns it, or one that is recorded', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const adds = (fake) => fake.calls.filter((call) => call.includes('owner add'));

  const byName = azFake({ appExists: true, spExists: true });
  assert.equal(ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: byName.run, say: quiet, now }).created, false);
  assert.deepEqual(adds(byName), []);

  const recorded = azFake({ appExists: true, spExists: true });
  assert.equal(ensureReaderApp({ displayName: 'sp-x-capevents' }, { clientId: APP, displayName: 'sp-x-capevents', clientSecret: 'kept', secretExpires: '2027-03-01', created: true }, { run: recorded.run, say: quiet, now }).created, true);
  assert.deepEqual(adds(recorded), []);

  const withoutSecret = azFake({ appExists: true, spExists: true });
  ensureReaderApp({ displayName: 'sp-x-capevents' }, { clientId: APP, displayName: 'sp-x-capevents', created: false }, { run: withoutSecret.run, say: quiet, now });
  assert.deepEqual(adds(withoutSecret), [], 'not even when a new secret is made for it');
});

test('a principal that Entra has not replicated yet is waited for, and a refusal that will not change is reported at once', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const waits = [];
  const slow = azFake({ appExists: true, spCreateFailures: 2, spVisibleAfter: 3 });
  const reader = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: slow.run, say: quiet, now, wait: (ms) => waits.push(ms) });
  assert.equal(reader.objectId, 'object-1');
  assert.equal(slow.calls.filter((call) => call.startsWith('ad sp create')).length, 3, 'the creation was asked again until it was accepted');
  assert.ok(waits.length >= 4, 'it waited between the attempts and between the lookups');

  const exists = azFake({ appExists: true, spExists: true, spVisibleAfter: 1, spCreateError: 'ERROR: The principal already exists.' });
  assert.equal(ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: exists.run, say: quiet, now, wait: () => {} }).objectId, 'object-1', 'a principal that a previous attempt made is not an error');

  const refused = azFake({ appExists: true, spCreateError: 'ERROR: Insufficient privileges to complete the operation.' });
  assert.throws(() => ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: refused.run, say: quiet, now, wait: () => { throw new Error('must not wait'); } }), /az ad failed/);
  assert.equal(refused.calls.filter((call) => call.startsWith('ad sp create')).length, 1);
});

test('connecting the accelerator returns the five secrets and never says them, and an administrator is needed for the Viewer role', async () => {
  const reader = { displayName: 'sp-x-capevents', tenantId: TENANT, clientId: APP, objectId: 'o', clientSecret: 'the-secret', secretExpires: '2027-04-01' };
  const spoken = [];
  const commands = [];
  const kusto = async (csl) => {
    commands.push(csl);
    return csl.startsWith('.add') ? { status: 200 } : { status: 200, json: { Tables: [{ Rows: [['Database X Viewer', `aadapp=${APP};${TENANT}`]] }] } };
  };
  const connected = await connectCapacityEvents({ queryUri: `${URI}/`, database: 'Capacity Utilization', displayName: 'sp-x-capevents' }, {}, {
    token: () => 'kusto-token', kusto, ensureReaderApp: () => reader, log: (line) => spoken.push(line),
  });
  assert.deepEqual(connected.secrets, {
    [CAPACITY_EVENTS_SECRETS.queryUri]: URI, [CAPACITY_EVENTS_SECRETS.database]: 'Capacity Utilization', [CAPACITY_EVENTS_SECRETS.tenantId]: TENANT,
    [CAPACITY_EVENTS_SECRETS.clientId]: APP, [CAPACITY_EVENTS_SECRETS.clientSecret]: 'the-secret',
  });
  assert.deepEqual(Object.keys(connected.secrets), ['CAPACITY_EVENTS_QUERY_URI', 'CAPACITY_EVENTS_DATABASE', 'CAPACITY_EVENTS_TENANT_ID', 'CAPACITY_EVENTS_CLIENT_ID', 'CAPACITY_EVENTS_CLIENT_SECRET']);
  assert.equal(connected.record.queryUri, URI);
  assert.equal(commands.length, 2);
  assert.equal(spoken.some((line) => line.includes('the-secret') || line.includes('kusto-token')), false, 'nothing that was said holds a secret');

  const refused = connectCapacityEvents({ queryUri: URI, database: 'Capacity Utilization', displayName: 'x' }, {}, { token: () => 't', kusto: async () => ({ status: 403, text: '' }), ensureReaderApp: () => reader, log: quiet });
  await assert.rejects(() => refused, /administrator of the database "Capacity Utilization"\. Ask one to run:\n {2}\.add database/);
  await assert.rejects(() => connectCapacityEvents({ queryUri: URI, database: 'd', displayName: 'x' }, {}, { token: () => 't', kusto: async () => ({ status: 500, text: 'boom' }), ensureReaderApp: () => reader, log: quiet }), /did not accept the command \(HTTP 500\): boom/);
  await assert.rejects(() => connectCapacityEvents({ queryUri: URI, database: 'd', displayName: 'x' }, {}, {
    token: () => 't', kusto: async (csl) => (csl.startsWith('.add') ? { status: 200 } : { status: 200, json: { Tables: [{ Rows: [] }] } }), ensureReaderApp: () => reader, log: quiet,
  }), /is not listed as a viewer/);
});

test('the KQL database is asked for a new principal only when it is old enough, and a refusal of one that was asked for too early says what to do', async () => {
  const reader = { displayName: 'sp-x-capevents', tenantId: TENANT, clientId: APP, objectId: 'o', clientSecret: 'the-secret', secretExpires: '2027-04-01' };
  const now = Date.parse('2027-01-01T00:00:00Z');
  const connect = async (principalCreated, kusto) => {
    const events = [];
    const spoken = [];
    const accepted = async (csl) => {
      events.push('kusto');
      return csl.startsWith('.add') ? { status: 200 } : { status: 200, json: { Tables: [{ Rows: [['Database X Viewer', `aadapp=${APP};${TENANT}`]] }] } };
    };
    await connectCapacityEvents({ queryUri: URI, database: 'Capacity Utilization', displayName: 'sp-x-capevents' }, {}, {
      token: () => 't', kusto: kusto ?? accepted, ensureReaderApp: () => ({ ...reader, principalCreated }), log: (line) => spoken.push(line), now: () => now, wait: async (ms) => { events.push(`wait ${ms}`); },
    });
    return { events, spoken };
  };
  assert.equal(SETTLE_SECONDS, 240);

  const fresh = await connect('2026-12-31T23:59:50Z');
  assert.deepEqual(fresh.events.slice(0, 2), ['wait 230000', 'kusto'], 'it waits what is missing of four minutes, and only then asks the database');
  assert.match(fresh.spoken.join('\n'), /created 10 s ago\. Waiting 230 s before the KQL database is asked for it/);
  assert.equal((await connect('2026-12-31T23:50:00Z')).events.some((event) => event.startsWith('wait')), false, 'an app registration of ten minutes ago is not waited for');
  assert.equal((await connect(undefined)).events.some((event) => event.startsWith('wait')), false, 'an age that is not known is not waited for');

  const rejected = connect('2026-12-31T23:50:00Z', async () => ({ status: 400, text: 'Bad request: Request is invalid and cannot be executed.' }));
  await assert.rejects(() => rejected, /does not accept the app registration "sp-x-capevents" \(HTTP 400.*asked for too early.*Wait and run the deployment again, or delete the app registration "sp-x-capevents"/s);
});

test('the Capacity Events principal that a run created is kept in the deployment state without its age, and with whether the deployment made it', async () => {
  const reader = { displayName: 'sp-x-capevents', tenantId: TENANT, clientId: APP, objectId: 'o', clientSecret: 'the-secret', secretExpires: '2027-04-01' };
  const kusto = async (csl) => (csl.startsWith('.add') ? { status: 200 } : { status: 200, json: { Tables: [{ Rows: [['Viewer', `aadapp=${APP};${TENANT}`]] }] } });
  const connect = (ensure, previous = {}) => connectCapacityEvents({ queryUri: URI, database: 'Capacity Utilization', displayName: 'sp-x-capevents' }, previous, {
    token: () => 't', ensureReaderApp: ensure, log: quiet, kusto, now: () => Date.parse('2027-01-01T00:00:00Z'), wait: async () => {},
  });
  const connected = await connect(() => ({ ...reader, created: true, principalCreated: '2020-01-01T00:00:00Z' }));
  assert.deepEqual(Object.keys(connected.record).sort(), ['clientId', 'clientSecret', 'created', 'database', 'displayName', 'objectId', 'queryUri', 'secretExpires', 'tenantId']);

  // With the real function: made by the run, or an app registration that was there and that the signed-in user owns.
  const now = new Date('2027-01-01T00:00:00Z');
  const made = azFake();
  assert.equal((await connect((app, previous) => ensureReaderApp(app, previous, { run: made.run, say: quiet, now }))).record.created, true);
  const adopted = azFake({ appExists: true, spExists: true });
  assert.equal((await connect((app, previous) => ensureReaderApp(app, previous, { run: adopted.run, say: quiet, now }))).record.created, false, 'an app registration that was there is recorded as one that the deployment did not make');
  const rerun = azFake({ appExists: true, spExists: true });
  const record = { displayName: 'sp-x-capevents', clientId: APP, clientSecret: 'kept', secretExpires: '2027-03-01', created: true };
  assert.equal((await connect((app, previous) => ensureReaderApp(app, previous, { run: rerun.run, say: quiet, now }), record)).record.created, true, 'and a rerun keeps what the record says');
});

test('the secrets of the Capacity Events reader are the ones rayfin.yml declares and the function reads', () => {
  const declared = [...readFileSync(fileURLToPath(new URL('../rayfin/rayfin.yml', import.meta.url)), 'utf8').matchAll(/^ {2}- name: ([A-Z][A-Z0-9_]+)$/gm)].map((match) => match[1]);
  for (const name of Object.values(CAPACITY_EVENTS_SECRETS)) assert.ok(declared.includes(name), `${name} is declared in rayfin/rayfin.yml`);
  const functionSource = readFileSync(fileURLToPath(new URL('../packages/functions/src/capacity-events.ts', import.meta.url)), 'utf8');
  for (const name of Object.values(CAPACITY_EVENTS_SECRETS)) assert.ok(functionSource.includes(name), `${name} is read by the function`);
});

test('the default model, its version and its quota are the ones the template carries, and a name that was not given is left to the template', () => {
  const bicep = readFileSync(fileURLToPath(new URL('../infra/main.bicep', import.meta.url)), 'utf8');
  const parameter = (name) => new RegExp(`^param ${name} \\w+ = (.+)$`, 'm').exec(bicep)?.[1].trim().replace(/^'|'$/g, '');
  assert.equal(parameter('modelName'), DEFAULT_MODEL);
  assert.equal(parameter('modelVersion'), MODEL_VERSIONS[DEFAULT_MODEL]);
  assert.equal(Number(parameter('modelCapacity')), DEFAULT_CAPACITY);
  const agentFile = JSON.parse(readFileSync(fileURLToPath(new URL('../agent/agent.json', import.meta.url)), 'utf8'));
  assert.equal(agentFile.model, DEFAULT_MODEL, 'agent/azure.yaml (and so agent.json) names the default model');
  assert.equal(parameter('environmentName'), 'cuplanner');
  assert.equal(parameter('location'), 'swedencentral');
  assert.ok(MIN_CAPACITY < DEFAULT_CAPACITY);
  assert.equal(versionOf('gpt-6.1-sol'), '2026-09-29');
  assert.equal(versionOf('gpt-5.5'), undefined, 'a model that is not in the list has no version of ours');
  assert.equal(versionOf('nope'), undefined);
  assert.equal(deploymentNameFor({ model: 'gpt-5.5' }), 'gpt-5.5');
  assert.equal(deploymentNameFor({ model: 'gpt-5.5', modelDeployment: 'mine' }), 'mine');
  assert.equal(movesToAnotherDeployment({ model: 'gpt-5.5' }, { azure: { modelDeploymentName: 'gpt-5.5' } }), false);
  assert.equal(movesToAnotherDeployment({ model: 'gpt-6' }, { azure: { modelDeploymentName: 'gpt-5.5' } }), true);
  assert.equal(movesToAnotherDeployment({ model: 'gpt-6' }, {}), false, 'a first deployment moves nothing');
  assert.deepEqual(nameProblems({}), []);
  assert.equal(nameProblems({ resourceGroup: 'rg.', foundryName: 'A', foundryProject: 'x', modelDeployment: '-' }).length, 4);
  assert.deepEqual(nameProblems({ resourceGroup: 'rg-x_(1)', foundryName: 'aif-x', foundryProject: 'proj_1', modelDeployment: 'gpt-5.5' }), []);
});
