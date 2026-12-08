// Creates or updates the "Contoso Retail (AI CU demo)" semantic model in the Fabric workspace you name, then refreshes it.
// Usage: node demo-model/deploy.mjs --workspace <id> [--no-refresh] [--with-rls [--rls-member <user>]]
//        node demo-model/deploy.mjs --workspace <id> --refresh-only
//        node demo-model/deploy.mjs --workspace <id> --delete
// --with-rls adds the optional row-level security role (optional/roles/) to the definition. A run without it sends the definition without the role, which takes the role out again.
// Needs `az login` (tokens come from the az CLI and are never printed). Safe to re-run: an existing model is updated in place.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../scripts/lib/cli.mjs';
import { MODEL_NAME, fabric, fail, findModel, powerbi, sleep, workspaceFrom } from './common.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MODEL_DESCRIPTION =
  'Synthetic Import-mode retail star schema (300,000 sales rows) used to demo and test the AI Capacity Planner advisor. Data is generated in Power Query M.';
const USAGE = 'Usage: node demo-model/deploy.mjs --workspace <id> [--no-refresh] [--with-rls [--rls-member <user>]] | --refresh-only | --delete';

// The optional role is the file optional/roles/<name>.tmdl; it is sent as definition/roles/<name>.tmdl, where TMDL keeps the roles of a model.
const ROLE = 'Single region';
const ROLE_FILE = `optional/roles/${ROLE}.tmdl`;
const ROLE_PART = `definition/roles/${ROLE}.tmdl`;
const quoted = (name) => `'${name.replace(/'/g, "''")}'`;

// The shapes of a role member: a user principal name or e-mail address (the ASCII characters that Microsoft Entra allows in the name), or the object id of a user.
// Nothing else is written into the TMDL, where the member is always quoted.
const MEMBER_SHAPES = [/^[A-Za-z0-9._+'#!^~-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i];

export function validateRlsMember(value) {
  if (typeof value !== 'string' || value.length > 254 || !MEMBER_SHAPES.some((shape) => shape.test(value))) {
    throw new Error(`--rls-member must be a user principal name or an e-mail address in ASCII, such as name@contoso.com, or the object id of a user (a GUID), not ${JSON.stringify(String(value).slice(0, 80))}. Add anyone else on the Security page of the model.`);
  }
  return value;
}

// Every argument is an option of the script or the value of one: a mistyped option (a single dash, a dash that a word processor made, a word alone) is refused, because a run
// without --with-rls sends the definition without the role and so takes the role out of the model.
export function parseDeployArgs(argv) {
  const options = { workspace: undefined, delete: false, refreshOnly: false, noRefresh: false, withRls: false, member: undefined };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--delete') options.delete = true;
    else if (arg === '--refresh-only') options.refreshOnly = true;
    else if (arg === '--no-refresh') options.noRefresh = true;
    else if (arg === '--with-rls') options.withRls = true;
    else if (arg === '--workspace' || arg === '--rls-member') {
      if (seen.has(arg)) throw new Error(`${arg} can be given once${arg === '--rls-member' ? ': the role has one member' : ''}.`);
      seen.add(arg);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        // A workspace that is missing is said by workspaceFrom, as before.
        if (arg === '--rls-member') throw new Error('--rls-member needs a value: the user principal name or the object id of the member.');
        continue;
      }
      i++;
      if (arg === '--workspace') options.workspace = value;
      else options.member = value;
    } else throw new Error(`${arg.startsWith('--') ? 'Unknown option' : 'Unexpected argument'}: ${arg}\n${USAGE}`);
  }
  if (options.withRls && (options.delete || options.refreshOnly)) {
    throw new Error(`--with-rls changes the definition of the model, so it cannot be combined with ${options.delete ? '--delete' : '--refresh-only'}.`);
  }
  if (options.member !== undefined) {
    if (!options.withRls) throw new Error('--rls-member needs --with-rls: the member goes into the role that --with-rls adds.');
    validateRlsMember(options.member);
  }
  return options;
}

// What a run with --with-rls says afterwards: who the role applies to, and where its members are managed. A run without it says nothing more.
export function rlsNotes({ withRls = false, member } = {}) {
  if (!withRls) return [];
  const security = `the model's Security page (in the workspace, the "..." menu of the model, then Security)`;
  return [
    `Row-level security: the model has the role "${ROLE}". People who have only Viewer, Read or Build access and are in no role cannot read the model's data; workspace Admin, Member and Contributor, and the model owner, are not subject to it.`,
    member === undefined
      ? `Add the people the role applies to on ${security}.`
      : `${member} was sent as the member of the role. The Fabric documentation does not say that a member sent in a definition is kept, so check ${security} and add the member there if the role has none.`,
  ];
}

async function waitForOperation(api, res, label) {
  const id = res.headers.get('x-ms-operation-id');
  let delay = Math.min(Math.max(Number(res.headers.get('retry-after')) || 2, 1), 5);
  const started = Date.now();
  for (;;) {
    await api.sleep(delay * 1000);
    const stateRes = await api.fabric('GET', `/operations/${id}`);
    if (!stateRes.ok) await fail(stateRes, `${label} status`);
    const state = await stateRes.json();
    console.log(`  ${label}: ${state.status}`);
    if (state.status === 'Succeeded') return id;
    if (state.status === 'Failed') throw new Error(`${label} failed: ${JSON.stringify(state.error)}`);
    if (Date.now() - started > 10 * 60_000) throw new Error(`${label} timed out after 10 minutes`);
    delay = Math.min(delay * 1.5, 10);
  }
}

// The parts of the model definition that Fabric takes, sorted by path. With withRls the optional role is added, with its ref role line in model.tmdl, and with member that user is put in it.
// readFile is there so that a test can feed files with other line endings.
export function definitionParts({ withRls = false, member, readFile = readFileSync } = {}) {
  if (member !== undefined) {
    if (!withRls) throw new Error('--rls-member needs --with-rls: the member goes into the role that --with-rls adds.');
    validateRlsMember(member);
  }
  const readText = (file) => readFile(file, 'utf8').replace(/\r\n/g, '\n');
  const files = [join(here, 'definition.pbism')];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.tmdl')) files.push(full);
    }
  };
  walk(join(here, 'definition'));
  const parts = files.map((file) => ({ path: relative(here, file).split('\\').join('/'), text: readText(file) }));
  if (withRls) {
    const model = parts.find((part) => part.path === 'definition/model.tmdl');
    model.text = `${model.text.replace(/\n*$/, '\n')}\nref role ${quoted(ROLE)}\n`;
    const role = readText(join(here, ROLE_FILE));
    parts.push({ path: ROLE_PART, text: member === undefined ? role : `${role.replace(/\n*$/, '\n')}\n\tmember ${quoted(member)}\n` });
  }
  return parts
    .map(({ path, text }) => ({ path, payload: Buffer.from(text, 'utf8').toString('base64'), payloadType: 'InlineBase64' }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

async function createModel(api, workspaceId, parts) {
  console.log(`Creating "${MODEL_NAME}" (${parts.length} definition parts)...`);
  const res = await api.fabric('POST', `/workspaces/${workspaceId}/semanticModels`, {
    displayName: MODEL_NAME,
    description: MODEL_DESCRIPTION,
    definition: { format: 'TMDL', parts },
  });
  if (res.status === 200 || res.status === 201) return res.json();
  if (res.status !== 202) await fail(res, 'create');
  const operationId = await waitForOperation(api, res, 'create');
  const result = await api.fabric('GET', `/operations/${operationId}/result`);
  if (!result.ok) await fail(result, 'create result');
  return result.json();
}

async function updateModel(api, workspaceId, id, parts) {
  console.log(`Updating the definition of "${MODEL_NAME}" (${parts.length} definition parts)...`);
  const res = await api.fabric('POST', `/workspaces/${workspaceId}/semanticModels/${id}/updateDefinition`, {
    definition: { format: 'TMDL', parts },
  });
  if (res.status === 200) return;
  if (res.status !== 202) await fail(res, 'update definition');
  await waitForOperation(api, res, 'update');
}

async function refreshModel(api, workspaceId, id) {
  console.log('Starting a full refresh...');
  let res;
  for (let attempt = 0; attempt < 12; attempt++) {
    res = await api.powerbi('POST', `/groups/${workspaceId}/datasets/${id}/refreshes`, {
      type: 'Full',
      commitMode: 'transactional',
    });
    // A model that was just created can take a moment to show up in the Power BI API.
    if (res.status !== 404) break;
    await api.sleep(5000);
  }
  if (res.status !== 202) await fail(res, 'start refresh');
  const refreshId = res.headers.get('x-ms-request-id');

  const started = Date.now();
  let delay = 3;
  let lastStatus = '';
  let detail;
  for (;;) {
    await api.sleep(delay * 1000);
    const statusRes = await api.powerbi('GET', `/groups/${workspaceId}/datasets/${id}/refreshes/${refreshId}`);
    if (!statusRes.ok) await fail(statusRes, 'refresh status');
    detail = await statusRes.json();
    if (detail.status !== lastStatus) {
      console.log(`  refresh: ${detail.status} (${Math.round((Date.now() - started) / 1000)} s)`);
      lastStatus = detail.status;
    }
    if (['Completed', 'Failed', 'Cancelled', 'Disabled', 'TimedOut'].includes(detail.status)) break;
    if (Date.now() - started > 15 * 60_000) throw new Error('refresh did not finish within 15 minutes');
    delay = Math.min(delay * 1.5, 15);
  }

  if (detail.status !== 'Completed') {
    console.error(JSON.stringify({ status: detail.status, extendedStatus: detail.extendedStatus, messages: detail.messages }, null, 2));
    throw new Error(`refresh ended with status ${detail.status}`);
  }
  const latest = await api.powerbi('GET', `/groups/${workspaceId}/datasets/${id}/refreshes?$top=1`);
  const entry = latest.ok ? (await latest.json()).value?.[0] : undefined;
  const startTime = entry?.startTime ?? detail.startTime;
  const endTime = entry?.endTime ?? detail.endTime;
  const seconds = startTime && endTime ? Math.round((new Date(endTime) - new Date(startTime)) / 1000) : null;
  console.log(`Refresh ${entry?.status ?? detail.status}: ${seconds === null ? 'duration unknown' : `${seconds} s`} (${startTime} to ${endTime})`);
}

// deps replaces what leaves the machine (the Fabric and Power BI calls, the model lookup), so that a test can run this with fakes.
export async function main(argv = process.argv.slice(2), deps = {}) {
  const api = { fabric, powerbi, findModel, sleep, ...deps };
  const options = parseDeployArgs(argv);
  const workspaceId = workspaceFrom(() => options.workspace);

  if (options.delete) {
    const model = await api.findModel(workspaceId);
    if (!model) return console.log(`No semantic model named "${MODEL_NAME}" in workspace ${workspaceId}; nothing to delete.`);
    const res = await api.fabric('DELETE', `/workspaces/${workspaceId}/semanticModels/${model.id}`);
    if (!res.ok) await fail(res, 'delete');
    return console.log(`Deleted "${MODEL_NAME}" (${model.id}).`);
  }

  let model = await api.findModel(workspaceId);
  if (options.refreshOnly) {
    if (!model) throw new Error(`No semantic model named "${MODEL_NAME}" to refresh. Run without --refresh-only first.`);
  } else {
    const parts = definitionParts(options);
    if (model) await updateModel(api, workspaceId, model.id, parts);
    else model = await createModel(api, workspaceId, parts);
  }
  console.log(`Model id: ${model.id}`);
  console.log(`Workspace id: ${workspaceId}`);

  if (!options.noRefresh) await refreshModel(api, workspaceId, model.id);
  for (const line of rlsNotes(options)) console.log(line);
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
