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

// A runner for az that answers from what has been "created" so far, the way az does: `ad sp show` fails (it does not answer empty) for a principal that is not there, and what was
// created a moment ago can be missing for a few more lookups (Entra replicates). `spCreateFailures` makes `ad sp create` fail that many times with "does not exist".
function azFake({ appExists = false, spExists = false, spCreateFailures = 0, spVisibleAfter = 0, spCreateError, spCreated = '2026-12-31T23:59:30Z' } = {}) {
  const calls = [];
  const state = { app: appExists, sp: spExists, failures: spCreateFailures, shows: 0 };
  const failure = (detail) => Object.assign(new Error('az ad failed (exit 3).'), { detail });
  const answer = (args, options) => {
    calls.push(args.join(' '));
    if (args[0] === 'account') return TENANT;
    if (args[0] === 'ad' && args[1] === 'app' && args[2] === 'list') return state.app ? APP : '';
    if (args[0] === 'ad' && args[1] === 'app' && args[2] === 'create') { state.app = true; return APP; }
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
    },
    azJson: () => ({}),
    azTsv: answer,
  };
  return { calls, run };
}

test('the reader is an app registration that is created once, found again by its exact name, and given a secret only when there is none to use', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const first = azFake();
  const created = ensureReaderApp({ displayName: 'sp-x-capevents' }, {}, { run: first.run, say: quiet, now });
  assert.deepEqual(created, { displayName: 'sp-x-capevents', tenantId: TENANT, clientId: APP, objectId: 'object-1', clientSecret: 'a-new-secret', secretExpires: '2027-04-01', principalCreated: '2026-12-31T23:59:30Z' });
  assert.ok(first.calls.some((call) => call.startsWith('ad app create --display-name sp-x-capevents --sign-in-audience AzureADMyOrg')));
  assert.ok(first.calls.some((call) => call.startsWith('ad sp create --id')));
  assert.match(first.calls.find((call) => call.includes('credential reset')), /--append .*--end-date 2027-04-01/, 'a new secret is added beside the others, never replacing them');

  const again = azFake({ appExists: true, spExists: true });
  const kept = ensureReaderApp({ displayName: 'sp-x-capevents' }, { clientId: APP, clientSecret: 'kept', secretExpires: '2027-03-01' }, { run: again.run, say: quiet, now });
  assert.equal(kept.clientSecret, 'kept');
  assert.equal(again.calls.some((call) => call.includes('app create') || call.includes('credential reset') || call.includes('sp create')), false, 'nothing is created again');

  const lapsed = azFake({ appExists: true, spExists: true });
  const renewed = ensureReaderApp({ displayName: 'sp-x-capevents' }, { clientId: APP, clientSecret: 'old', secretExpires: '2027-01-05' }, { run: lapsed.run, say: quiet, now });
  assert.equal(renewed.clientSecret, 'a-new-secret', 'a secret that ends in days is replaced');
  const other = azFake({ appExists: true, spExists: true });
  assert.equal(ensureReaderApp({ displayName: 'sp-x-capevents' }, { clientId: 'someone-else', clientSecret: 'not-mine', secretExpires: '2027-03-01' }, { run: other.run, say: quiet, now }).clientSecret, 'a-new-secret', 'the secret of another app is never reused');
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

test('the Capacity Events principal that a run created is kept in the deployment state without its age', async () => {
  const reader = { displayName: 'sp-x-capevents', tenantId: TENANT, clientId: APP, objectId: 'o', clientSecret: 'the-secret', secretExpires: '2027-04-01' };
  const connected = await connectCapacityEvents({ queryUri: URI, database: 'Capacity Utilization', displayName: 'sp-x-capevents' }, {}, {
    token: () => 't', ensureReaderApp: () => ({ ...reader, principalCreated: '2020-01-01T00:00:00Z' }), log: quiet,
    kusto: async (csl) => (csl.startsWith('.add') ? { status: 200 } : { status: 200, json: { Tables: [{ Rows: [['Viewer', `aadapp=${APP};${TENANT}`]] }] } }),
  });
  assert.deepEqual(Object.keys(connected.record).sort(), ['clientId', 'clientSecret', 'database', 'displayName', 'objectId', 'queryUri', 'secretExpires', 'tenantId']);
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
