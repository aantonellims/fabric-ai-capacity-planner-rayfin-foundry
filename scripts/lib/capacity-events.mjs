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

// The app registration that reads the accelerator, created once and found again by its exact name. A secret is added when there is none that this run can use.
// Microsoft Entra answers from one replica and writes to another: an app registration or a principal that was created a moment ago can be "not found" for a few seconds, and
// `az ad sp show` fails (it does not answer empty) for a principal that does not exist yet, so the lookups allow failure and the steps that follow a creation are repeated.
const NOT_REPLICATED_YET = /does not exist|could not be found|not found|ResourceNotFound/i;
const notReplicatedYet = (error) => NOT_REPLICATED_YET.test(String(error?.detail ?? error?.message ?? error));
export function ensureReaderApp({ displayName }, previous = {}, { run = { az, azJson, azTsv }, say = log, now = new Date(), wait } = {}) {
  const retry = (work, retryable = notReplicatedYet) => withAttempts(work, { attempts: 10, retryable, ...(wait ? { wait } : {}) });
  const tenantId = run.azTsv(['account', 'show', '--query', 'tenantId']);
  let appId = run.azTsv(['ad', 'app', 'list', '--filter', `displayName eq ${odataString(displayName)}`, '--query', '[0].appId']);
  if (!appId) {
    say(`Creating the Entra app registration "${displayName}"...`);
    appId = run.azTsv(['ad', 'app', 'create', '--display-name', displayName, '--sign-in-audience', 'AzureADMyOrg', '--query', 'appId']);
  }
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
    say(`Creating a client secret for "${displayName}" (valid ${SECRET_DAYS} days; the previous one, if any, is not stored locally)...`);
    secretExpires = secretEnd(now);
    clientSecret = retry(() => run.azTsv(['ad', 'app', 'credential', 'reset', '--id', appId, '--append', '--display-name', `capacity-events-${now.toISOString().slice(0, 10)}`, '--end-date', secretExpires, '--query', 'password']));
  }
  const principalCreated = run.azTsv(['ad', 'sp', 'show', '--id', appId, '--query', 'createdDateTime'], { allowFailure: true }) || undefined;
  return { displayName, tenantId, clientId: appId, objectId, clientSecret, secretExpires, principalCreated };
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
