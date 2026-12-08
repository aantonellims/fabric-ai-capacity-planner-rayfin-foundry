// The optional connection of the app to the Capacity Events accelerator (the Fabric Platform Monitoring accelerator): what lets the planner read the cost of its test queries, with
// FUAM or any other source. It needs a service principal that may only read the accelerator's "Capacity Utilization" KQL database, and five Rayfin secrets that name the database and
// the principal (rayfin/rayfin.yml declares them; the functions capacity-events.ts read them). Why a service principal and not the app's own identity: see packages/functions/src/capacity-events.ts.
import { az, azJson, azTsv, azureToken, log, odataString, sleep, withAttempts } from './cli.mjs';

export const CAPACITY_EVENTS_SECRETS = {
  queryUri: 'CAPACITY_EVENTS_QUERY_URI',
  database: 'CAPACITY_EVENTS_DATABASE',
  tenantId: 'CAPACITY_EVENTS_TENANT_ID',
  clientId: 'CAPACITY_EVENTS_CLIENT_ID',
  clientSecret: 'CAPACITY_EVENTS_CLIENT_SECRET',
};

// The same shapes that the function accepts (packages/functions/src/capacity-events.ts): the principal's token is good for every Kusto cluster it can read, so it must only go to the
// one that was named, and the address is checked before anything is created.
export const QUERY_URI = /^https:\/\/[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*\.kusto\.fabric\.microsoft\.com\/?$/i;
export const DATABASE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,127}$/;
export const DEFAULT_DATABASE = 'Capacity Utilization';
export const KUSTO_RESOURCE = 'https://kusto.kusto.windows.net';
// A short life is wise for a secret that only reads: when it expires the app says so and a rerun of the deployment makes a new one.
export const SECRET_DAYS = 90;
export const RENEW_BEFORE_DAYS = 14;
// A KQL database that is asked for a principal before Microsoft Entra has published it answers HTTP 400 and kept answering it for more than 20 minutes (a command sent 4 seconds after the
// creation failed this way; the first command sent 2.4 minutes after the creation of another app registration was accepted at once). So the first command waits until the service principal is this old.
export const SETTLE_SECONDS = 240;

// What is wrong with the two options that connect the accelerator, one sentence each. The database is "Capacity Utilization" unless it is named.
export function capacityEventsProblems(options) {
  const problems = [];
  const { capacityEventsUri: uri, capacityEventsDatabase: database } = options;
  if (uri === undefined && database !== undefined) problems.push('--capacity-events-database needs --capacity-events-uri, the query address of the database.');
  if (uri !== undefined && !QUERY_URI.test(uri)) problems.push(`--capacity-events-uri "${uri}" is not the query address of a Fabric KQL database (https://<name>.<zone>.kusto.fabric.microsoft.com, nothing after it).`);
  if (database !== undefined && !DATABASE_NAME.test(database)) problems.push(`--capacity-events-database "${database}" is not a database name (letters, digits, spaces, periods, hyphens and underscores).`);
  return problems;
}

// The accelerator's Eventstream only receives the operation events of capacities in the region of its own workspace: Fabric answers "Cross-region is not supported for
// Microsoft.Fabric.CapacityOperationEvents" (seen live: capacityRegion=francecentral, subscriberRegion=westus3, the source failed while the Overview source of the same capacity kept running).
// The query address of the database does not say which region the accelerator is in, so what the check can say is which regions the capacities of the app are in: { status, detail, fix },
// or undefined when no capacity of the app is known with its region. `served` is [{ id, name, region }].
export const ACCELERATOR_REGION_RULE = 'The workspace of the accelerator has to be on a capacity in the same region as the capacities it watches: Fabric refuses the operation events of a capacity in another region ("Cross-region is not supported for Microsoft.Fabric.CapacityOperationEvents").';
export function acceleratorRegionCheck(served) {
  const byRegion = new Map();
  for (const capacity of Array.isArray(served) ? served : []) {
    const region = String(capacity?.region ?? '').trim();
    if (!region) continue;
    const key = region.toLowerCase().replace(/\s+/g, '');
    const entry = byRegion.get(key) ?? { region, names: [] };
    const name = capacity.name ?? capacity.id;
    if (name && !entry.names.includes(name)) entry.names.push(name);
    byRegion.set(key, entry);
  }
  if (!byRegion.size) return undefined;
  const regions = [...byRegion.values()];
  if (regions.length === 1) return { status: 'ok', detail: `the capacities the app serves are in ${regions[0].region}: the workspace of the accelerator has to be on a capacity in the same region` };
  const list = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);
  return {
    status: 'warn',
    detail: `the capacities the app serves are in ${regions.length} regions: ${regions.map((entry) => `${list(entry.names)} (${entry.region})`).join(', ')}`,
    fix: `${ACCELERATOR_REGION_RULE} One accelerator serves one region: the events of the capacities of the other regions do not reach it.`,
  };
}

// The control command that gives the principal the Viewer role on the database and nothing else. Adding a principal that is already a viewer changes nothing.
export function viewerCommand({ database, clientId, tenantId }) {
  if (!DATABASE_NAME.test(database)) throw new Error('The database name has a character that cannot be put in a KQL command.');
  return `.add database ['${database}'] viewers ('aadapp=${clientId};${tenantId}') 'AI Capacity Planner capacity events reader'`;
}

export const principalsQuery = (database) => `.show database ['${database}'] principals`;

// The control command that takes that Viewer role away again (teardown). Dropping a principal that is not a viewer changes nothing and is answered with success.
export function dropViewerCommand({ database, clientId, tenantId }) {
  if (!DATABASE_NAME.test(database)) throw new Error('The database name has a character that cannot be put in a KQL command.');
  return `.drop database ['${database}'] viewers ('aadapp=${clientId};${tenantId}')`;
}

// Sends a control command to the database (Kusto management API) with a token of the signed-in person, who has to be an administrator of the database. Both commands the deployment
// sends can be sent again (a viewer that is already one stays one, the other only reads), so a dropped connection is retried.
export async function kustoManagement({ queryUri, database, csl, token, request = fetch, attempts = 3, wait = sleep }) {
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await request(`${queryUri.replace(/\/$/, '')}/v1/rest/mgmt`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ db: database, csl }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      if (attempt < attempts) { await wait(2000 * attempt); continue; }
      throw new Error(`The KQL database did not answer (${error?.cause?.code ?? error?.cause?.message ?? error?.message}).`);
    }
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, json, text: text.slice(0, 400) };
  }
}

const flatRows = (answer) => (answer?.Tables?.[0]?.Rows ?? []).map((row) => row.map((cell) => String(cell ?? '')).join(' '));

// Whether the principal is a viewer of the database, from the answer of `.show database principals`.
export const isViewer = (answer, clientId) => flatRows(answer).some((row) => row.toLowerCase().includes(String(clientId).toLowerCase()) && /viewer/i.test(row));

// The days until a secret expires, or undefined when it is not known.
export const daysLeft = (expires, now = Date.now()) => (expires ? Math.floor((Date.parse(expires) - now) / 86_400_000) : undefined);

// A new secret is needed when there is none recorded (a new session or machine has none), or the recorded one is about to expire.
export const needsNewSecret = (record, now = Date.now()) => !record?.clientSecret || (daysLeft(record.secretExpires, now) ?? 0) < RENEW_BEFORE_DAYS;

const secretEnd = (now = new Date()) => new Date(now.getTime() + SECRET_DAYS * 86_400_000).toISOString().slice(0, 10);

// Who is signed in to the Azure CLI, as the object id that Microsoft Entra lists the owners of an app registration by: the user, or, when the CLI is signed in as a service principal, that
// principal (the CLI names it by its client id). `tsv(args)` runs az with -o tsv and answers its trimmed output, and throws when az fails.
export function signedInPrincipalId(tsv) {
  if (tsv(['account', 'show', '--query', 'user.type']) === 'servicePrincipal') {
    return tsv(['ad', 'sp', 'show', '--id', tsv(['account', 'show', '--query', 'user.name']), '--query', 'id']);
  }
  return tsv(['ad', 'signed-in-user', 'show', '--query', 'id']);
}

const words = (text) => String(text ?? '').split(/\s+/).filter(Boolean);
// The object ids of the owners of an app registration, and whether the principal is one of them (the ids are GUIDs: their letter case does not matter).
export const ownersOf = (tsv, appId) => words(tsv(['ad', 'app', 'owner', 'list', '--id', appId, '--query', '[].id']));
export const isOwner = (principalId, owners) => Boolean(principalId) && owners.some((id) => id.toLowerCase() === String(principalId).toLowerCase());

// The app registration that reads the accelerator. The one that this deployment recorded is looked up by its id, never by its name: Microsoft Entra allows several app registrations with the same
// name and, by default, lets any user register one, so a name says nothing about who made an app registration, and using a stranger's would give it a secret and the Viewer role on the database.
// With nothing recorded (a new machine or session), an app registration that already has the name is used only when the signed-in principal owns it (the run stops when there is one that it
// does not own); when there is none, it is created, and the signed-in principal is made its owner (makeOwner).
// A secret is added when there is none that this run can use.
// Microsoft Entra answers from one replica and writes to another: an app registration or a principal that was created a moment ago can be "not found" for a few seconds, and
// `az ad sp show` fails (it does not answer empty) for a principal that does not exist yet, so the lookups allow failure and the steps that follow a creation are repeated.
const NOT_REPLICATED_YET = /does not exist|could not be found|not found|ResourceNotFound/i;
const notReplicatedYet = (error) => NOT_REPLICATED_YET.test(String(error?.detail ?? error?.message ?? error));
const APP_GONE = 'APP_GONE';
// An app registration that a lookup does not find is asked for this many times before it is taken for gone (and made again): a replica that does not know it yet would otherwise leave a second
// one beside it, with a secret and a Viewer role of its own. The wait is 2 s, then 4 s.
const GONE_AFTER_ATTEMPTS = 3;

function recordedAppId(clientId, { run, retry }) {
  try {
    return retry(() => {
      const [found] = words(run.azTsv(['ad', 'app', 'list', '--filter', `appId eq ${odataString(clientId)}`, '--query', '[].appId']));
      if (!found) throw Object.assign(new Error('The app registration was not found.'), { code: APP_GONE });
      return found;
    }, (error) => error?.code === APP_GONE, GONE_AFTER_ATTEMPTS);
  } catch (error) {
    if (error?.code === APP_GONE) return undefined;
    throw error;
  }
}

const NEW_NAME = 'Give the reader another name with --service-principal <name> (or use another --environment, which changes the default name sp-<environment>-capevents)';
function ownedAppNamed(displayName, { run, say, retry, signedIn }) {
  const ids = words(run.azTsv(['ad', 'app', 'list', '--filter', `displayName eq ${odataString(displayName)}`, '--query', '[].appId']));
  if (!ids.length) return undefined;
  const principal = signedIn();
  const owned = ids.filter((id) => isOwner(principal, retry(() => ownersOf(run.azTsv, id))));
  if (owned.length === 1) {
    say(`Using the app registration "${displayName}" (client id ${owned[0]}) that you own.`);
    return owned[0];
  }
  if (owned.length) {
    throw new Error(`You own ${owned.length} app registrations called "${displayName}" (client ids ${owned.join(', ')}), so the name is ambiguous: the deployment cannot tell which one to use. `
      + 'Delete the ones you do not need in Microsoft Entra, or give the reader another name with --service-principal <name>.');
  }
  throw new Error(ids.length > 1
    ? `App registrations called "${displayName}" already exist in this tenant (client ids ${ids.join(', ')}). This deployment did not create them and you do not own any of them, so it will not use any of them: it would add a secret to one of them and give it the Viewer role on the KQL database. `
      + `${NEW_NAME}, or have the owner of one of them remove it, or become one of its owners, then run the deployment again.`
    : `An app registration called "${displayName}" already exists in this tenant (client id ${ids[0]}). This deployment did not create it and you are not its owner, so it will not use it: it would add a secret to it and give it the Viewer role on the KQL database. `
      + `${NEW_NAME}, or have the owner of that app registration remove it, or become one of its owners, then run the deployment again.`);
}

// Microsoft Entra does not make whoever creates an app registration with `az ad app create` an owner of it (seen live: the owner list of such an app registration is empty), and a later run
// with no record of it (a new machine or notebook session) would then take it for a stranger's. So the principal that signs in is made an owner right after the app registration is made.
// An app registration that was made a moment ago can be "not found" for a few seconds, so the write is repeated, and an answer that says the owner is already there counts as done. Any other
// refusal stops the run before a secret is made, and says that the app registration exists: it is not recorded, and a later run would not use it.
const OWNER_EXISTS = /already exist|already (?:an )?owner/i;
function makeOwner({ appId, principalId, displayName }, { run, retry }) {
  try {
    retry(() => {
      try {
        run.az(['ad', 'app', 'owner', 'add', '--id', appId, '--owner-object-id', principalId]);
      } catch (error) {
        if (!OWNER_EXISTS.test(String(error?.detail ?? error?.message ?? error))) throw error;
      }
    });
  } catch (error) {
    throw new Error(`Making you an owner of the app registration "${displayName}" (client id ${appId}) failed, so the run stops before a secret is added to it: ${String(error?.detail ?? error?.message ?? error).trim()}\n`
      + `The app registration was made and you do not own it, so a later run will not use it. Delete it in Microsoft Entra, or have a directory administrator add you as its owner (az ad app owner add --id ${appId} --owner-object-id ${principalId}), then run the deployment again.`, { cause: error });
  }
}

export function ensureReaderApp({ displayName }, previous = {}, { run = { az, azJson, azTsv }, say = log, now = new Date(), wait } = {}) {
  const retry = (work, retryable = notReplicatedYet, attempts = 10) => withAttempts(work, { attempts, retryable, ...(wait ? { wait } : {}) });
  let principal;
  const signedIn = () => (principal ??= signedInPrincipalId(run.azTsv));
  const context = { run, say, retry, signedIn };
  const tenantId = run.azTsv(['account', 'show', '--query', 'tenantId']);
  const recorded = Boolean(previous.clientId);
  let appId = recorded ? recordedAppId(previous.clientId, context) : ownedAppNamed(displayName, context);
  const madeNow = appId === undefined;
  if (madeNow) {
    // Who is signed in is read before the app registration is made: a sign-in that cannot be read then leaves nothing behind.
    const deployer = signedIn();
    say(`Creating the Entra app registration "${displayName}"...`);
    appId = run.azTsv(['ad', 'app', 'create', '--display-name', displayName, '--sign-in-audience', 'AzureADMyOrg', '--query', 'appId']);
    say(`Making you an owner of "${displayName}", so that a later run with no record of it can use it...`);
    makeOwner({ appId, principalId: deployer, displayName }, context);
  }
  // An app registration that is recorded keeps the name it has: what was asked for now is only the name of one that has to be made.
  const name = recorded && !madeNow ? (previous.displayName ?? displayName) : displayName;
  const principalId = () => run.azTsv(['ad', 'sp', 'show', '--id', appId, '--query', 'id'], { allowFailure: true });
  let objectId = principalId();
  if (!objectId) {
    retry(() => {
      try {
        run.az(['ad', 'sp', 'create', '--id', appId]);
      } catch (error) {
        if (!/already exists|already in use/i.test(String(error?.detail ?? error?.message))) throw error;
      }
    });
    objectId = retry(() => {
      const found = principalId();
      if (!found) throw new Error('The service principal does not exist yet.');
      return found;
    });
  }
  let { clientSecret, secretExpires } = previous.clientId === appId ? previous : {};
  if (needsNewSecret({ clientSecret, secretExpires }, now.getTime())) {
    say(`Creating a client secret for "${name}" (valid ${SECRET_DAYS} days; the previous one, if any, is not stored locally)...`);
    secretExpires = secretEnd(now);
    clientSecret = retry(() => run.azTsv(['ad', 'app', 'credential', 'reset', '--id', appId, '--append', '--display-name', `capacity-events-${now.toISOString().slice(0, 10)}`, '--end-date', secretExpires, '--query', 'password']));
  }
  const principalCreated = run.azTsv(['ad', 'sp', 'show', '--id', appId, '--query', 'createdDateTime'], { allowFailure: true }) || undefined;
  // `created` is whether this deployment made the app registration: what teardown reads to know that it may delete it (one that it did not make is deleted only while the signed-in
  // principal owns it). A rerun keeps what the record says.
  return { displayName: name, tenantId, clientId: appId, objectId, clientSecret, secretExpires, principalCreated, created: madeNow || (recorded && previous.created === true) };
}

// Connects the app to the accelerator: the principal, its Viewer role on the database, and the five secrets (returned, never printed). `deps` replaces the calls for the tests.
export async function connectCapacityEvents({ queryUri, database, displayName }, previous = {}, deps = {}) {
  const say = deps.log ?? log;
  const token = (deps.token ?? (() => azureToken(KUSTO_RESOURCE)))();
  const management = deps.kusto ?? ((csl) => kustoManagement({ queryUri, database, csl, token }));
  const { principalCreated, ...reader } = (deps.ensureReaderApp ?? ensureReaderApp)({ displayName }, previous);
  const created = Date.parse(principalCreated ?? '');
  const age = Number.isFinite(created) ? Math.max(0, ((deps.now ?? Date.now)() - created) / 1000) : Infinity;
  if (age < SETTLE_SECONDS) {
    const seconds = Math.ceil(SETTLE_SECONDS - age);
    say(`The app registration "${displayName}" was created ${Math.round(age)} s ago. Waiting ${seconds} s before the KQL database is asked for it: asked too early, it answers "bad request" and keeps answering it for a long time.`);
    await (deps.wait ?? sleep)(seconds * 1000);
  }
  say(`Giving "${displayName}" the Viewer role on the KQL database "${database}" (and nothing else)...`);
  const command = viewerCommand({ database, clientId: reader.clientId, tenantId: reader.tenantId });
  const added = await management(command);
  if (added.status === 401 || added.status === 403) {
    throw new Error(`The KQL database refused the command (HTTP ${added.status}): the account that deploys has to be an administrator of the database "${database}". Ask one to run:\n  ${command}\nthen run the deployment again.`);
  }
  if (added.status === 400) {
    throw new Error(`The KQL database does not accept the app registration "${displayName}" (HTTP 400, "Request is invalid"). A database that was asked for a principal before Microsoft Entra had published it answers this and kept doing so for more than 20 minutes; the deployment waits ${SETTLE_SECONDS / 60} minutes after it creates the app registration to avoid that, so this one was probably asked for too early (by an earlier run, or by hand). Wait and run the deployment again, or delete the app registration "${displayName}" in Microsoft Entra and run it again: the new one has an id the database was never asked for.`);
  }
  if (added.status >= 300) throw new Error(`The KQL database did not accept the command (HTTP ${added.status}): ${added.text.slice(0, 240)}`);
  const shown = await management(principalsQuery(database));
  if (shown.status === 200 && !isViewer(shown.json, reader.clientId)) throw new Error(`The principal ${reader.clientId} is not listed as a viewer of "${database}" after the command, so the app could not read it.`);
  return {
    record: { ...reader, queryUri: queryUri.replace(/\/$/, ''), database },
    secrets: {
      [CAPACITY_EVENTS_SECRETS.queryUri]: queryUri.replace(/\/$/, ''),
      [CAPACITY_EVENTS_SECRETS.database]: database,
      [CAPACITY_EVENTS_SECRETS.tenantId]: reader.tenantId,
      [CAPACITY_EVENTS_SECRETS.clientId]: reader.clientId,
      [CAPACITY_EVENTS_SECRETS.clientSecret]: reader.clientSecret,
    },
  };
}
