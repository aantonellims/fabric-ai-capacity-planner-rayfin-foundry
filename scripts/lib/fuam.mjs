// Where FUAM (Fabric Unified Admin Monitoring), the default source of the planner, is in the tenant that is deployed to: the workspace that holds it and its core semantic model (the Rayfin
// connector `fuamcore` reads that model as the signed-in user), and the pipeline that refreshes it (the app links to it). FUAM itself is not deployed from here: it is a prerequisite,
// deployed with its own notebook (https://github.com/microsoft/fabric-toolbox/tree/main/monitoring/fabric-unified-admin-monitoring).
// Nothing is guessed: whoever deploys says where FUAM is, by name or by id (--fuam-workspace, and --fuam-model when its core model is not called FUAM_Core_SM), and a deployment that does
// not say is refused unless it goes without FUAM (--skip-fuam). The catalog search below only tells a person who did not say where FUAM is readable; it never chooses.
import { GUID, fabric } from './cli.mjs';

export const FUAM_MODEL_NAME = 'FUAM_Core_SM';
export const FUAM_REFRESH_PIPELINE = 'Load_Capacity_Metrics_E2E';
export const FUAM_URL = 'https://github.com/microsoft/fabric-toolbox/tree/main/monitoring/fabric-unified-admin-monitoring';

// What stops a deployment whose options do not say where FUAM is. It is said before any call to Azure or Fabric.
export const FUAM_NOT_GIVEN = `--fuam-workspace is needed: the name (or id) of the workspace that holds FUAM's core semantic model (${FUAM_MODEL_NAME}). The deployment does not look for FUAM by itself. `
  + 'Run node scripts/preflight.mjs to see where this account can read it, or use --skip-fuam to deploy without FUAM.';

const sameName = (left, right) => String(left ?? '').trim().toLowerCase() === String(right ?? '').trim().toLowerCase();
const trimmed = (value) => String(value ?? '').trim();

// Searches the catalog of every workspace the account can reach (POST /v1/catalog/search, the search of the OneLake catalog) for semantic models named like FUAM's core model, as
// { displayName, workspaceId, workspaceName, itemId }. The search matches by words, so the exact name is picked afterwards. At most three pages of 100 are read.
export async function searchSemanticModels(query = FUAM_MODEL_NAME, request = fabric) {
  const found = [];
  let continuation;
  for (let page = 0; page < 3; page++) {
    // The continuation token already holds the search: Fabric refuses a request that repeats it (ConflictingFilterParameters).
    const answer = await request('POST', '/catalog/search', continuation ? { pageSize: 100, continuationToken: continuation } : { search: query, pageSize: 100 });
    if (answer.status !== 200 || !Array.isArray(answer.json?.value)) throw new Error(`The search of the Fabric catalog failed (HTTP ${answer.status}).`);
    for (const entry of answer.json.value) {
      if (entry?.type === 'SemanticModel') found.push({ displayName: entry.displayName, itemId: entry.id, workspaceId: entry.hierarchy?.workspace?.id, workspaceName: entry.hierarchy?.workspace?.displayName });
    }
    continuation = answer.json.continuationToken;
    if (!continuation) break;
  }
  return found;
}

// Where this account can read a semantic model called like FUAM's core model, for a person who did not say where FUAM is. It only informs: nothing is picked from it.
// sources is undefined when the search itself failed, which says nothing about where FUAM is.
export function fuamHint(sources) {
  if (!sources) return 'Where FUAM can be read could not be looked up here (the search of the Fabric catalog failed).';
  const where = [...new Set(sources.filter((source) => sameName(source.displayName, FUAM_MODEL_NAME) && (source.workspaceName ?? source.workspaceId)).map((source) => `"${source.workspaceName ?? source.workspaceId}"`))];
  return where.length
    ? `${FUAM_MODEL_NAME} is readable with this account in the workspace${where.length > 1 ? 's' : ''} ${where.join(', ')}.`
    : `No semantic model called ${FUAM_MODEL_NAME} is readable with this account: FUAM has to be deployed in the tenant first (${FUAM_URL}), and the account that deploys needs the Viewer role on its workspace and read access to its core model (the Read permission; Build too, to read its data).`;
}

// Every item of a list of the Fabric REST API, page after page. A refusal is an error that says what could not be listed.
async function listAll(route, request, what) {
  const all = [];
  let continuation;
  do {
    const page = await request('GET', `${route}${continuation ? `${route.includes('?') ? '&' : '?'}continuationToken=${encodeURIComponent(continuation)}` : ''}`);
    if (page.status !== 200 || !Array.isArray(page.json?.value)) throw new Error(`Could not list ${what} (HTTP ${page.status}).`);
    all.push(...page.json.value);
    continuation = page.json.continuationToken;
  } while (continuation);
  return all;
}

// The workspace that a name (any letter case) or an id points to, among those the signed-in account has a role in: { workspace: { id, displayName } } or { reason }.
async function findWorkspace(name, request) {
  if (!name) return { reason: 'No workspace was named.' };
  if (GUID.test(name)) {
    const answer = await request('GET', `/workspaces/${name}`);
    if (answer.status !== 200) return { reason: `The workspace ${name} is not available to this account (HTTP ${answer.status}).` };
    return { workspace: { id: name.toLowerCase(), displayName: answer.json.displayName } };
  }
  const matches = (await listAll('/workspaces', request, 'the Fabric workspaces')).filter((workspace) => sameName(workspace.displayName, name) && GUID.test(String(workspace.id)));
  if (matches.length === 1) return { workspace: { id: matches[0].id.toLowerCase(), displayName: matches[0].displayName } };
  if (matches.length > 1) {
    return { reason: `More than one workspace is called "${name}", so none was picked for you; give the id of the one you mean:\n${matches.map((workspace) => `  - ${workspace.displayName} (${workspace.id})`).join('\n')}` };
  }
  return { reason: `No workspace called "${name}" is available to this account. Give its name as the Fabric portal shows it, or its id (the GUID after /groups/ in its address), and check that this account has a role in it. The least it needs is the Viewer role: an Admin of the workspace adds it (Manage access).` };
}

// The semantic model that a name (any letter case) or an id points to inside a workspace: { model: { id, displayName } } or { reason }.
async function findModelIn(workspace, name, request) {
  if (!name) return { reason: 'No semantic model was named.' };
  if (GUID.test(name)) {
    const item = await request('GET', `/workspaces/${workspace.id}/items/${name}`);
    if (item.status !== 200) return { reason: `The item ${name} is not available in the workspace "${workspace.displayName}" (HTTP ${item.status}).` };
    if (item.json?.type !== 'SemanticModel') return { reason: `The item "${item.json?.displayName}" is a ${item.json?.type}, not a semantic model.` };
    return { model: { id: name.toLowerCase(), displayName: item.json.displayName } };
  }
  const models = await listAll(`/workspaces/${workspace.id}/items?type=SemanticModel`, request, `the semantic models of the workspace "${workspace.displayName}"`);
  const matches = models.filter((model) => sameName(model.displayName, name) && GUID.test(String(model.id)));
  if (matches.length === 1) return { model: { id: matches[0].id.toLowerCase(), displayName: matches[0].displayName } };
  if (matches.length > 1) {
    return { reason: `More than one semantic model is called "${name}" in the workspace "${workspace.displayName}", so none was picked for you; give the id of the one you mean:\n${matches.map((model) => `  - ${model.displayName} (${model.id})`).join('\n')}` };
  }
  const names = models.map((model) => model.displayName).filter(Boolean).sort((a, b) => String(a).localeCompare(String(b)));
  return { reason: `The workspace "${workspace.displayName}" has no semantic model called "${name}" that this account can read.${names.length ? ` Its semantic models: ${names.slice(0, 10).join(', ')}${names.length > 10 ? `, and ${names.length - 10} more` : ''}.` : ''}` };
}

// A workspace and a semantic model in it, each given by its name or by its id, looked up with the signed-in account: { model: { workspaceId, workspaceName, modelId, modelName } } when
// both exist and the item is a semantic model the account can read, else { reason } (what to fix). Ids are written in lower case.
export async function findSemanticModel({ workspace, model }, request = fabric) {
  const found = await findWorkspace(trimmed(workspace), request);
  if (!found.workspace) return { reason: found.reason };
  const inside = await findModelIn(found.workspace, trimmed(model), request);
  if (!inside.model) return { reason: inside.reason };
  return { model: { workspaceId: found.workspace.id, workspaceName: found.workspace.displayName, modelId: inside.model.id, modelName: inside.model.displayName } };
}

// FUAM's core model as the options name it: --fuam-workspace, and --fuam-model, which is FUAM_Core_SM unless it says otherwise. The same result as findSemanticModel.
export function findFuam(options, request = fabric) {
  return findSemanticModel({ workspace: options.fuamWorkspace, model: trimmed(options.fuamModel) || FUAM_MODEL_NAME }, request);
}

// Checks an item that was named by its ids: it exists, it is a semantic model, and it is readable with this account. Returns its names; says what is wrong with an error.
export async function describeSemanticModel(workspaceId, modelId, request = fabric) {
  const found = await findSemanticModel({ workspace: workspaceId, model: modelId }, request);
  if (!found.model) throw new Error(found.reason);
  return found.model;
}

// The data pipeline that refreshes FUAM's capacity data, in the FUAM workspace. The app only builds a link to it, so a pipeline that is not found is not an error.
export async function findRefreshPipeline(workspaceId, request = fabric) {
  let continuation;
  do {
    const page = await request('GET', `/workspaces/${workspaceId}/items?type=DataPipeline${continuation ? `&continuationToken=${encodeURIComponent(continuation)}` : ''}`);
    if (page.status !== 200 || !Array.isArray(page.json?.value)) return undefined;
    const found = page.json.value.find((item) => sameName(item.displayName, FUAM_REFRESH_PIPELINE) && GUID.test(String(item.id)));
    if (found) return found.id.toLowerCase();
    continuation = page.json.continuationToken;
  } while (continuation);
  return undefined;
}

// The build-time settings of the frontend (packages/frontend/.env.production.local, which Vite reads over .env and git does not track): where FUAM is refreshed, for the link of step 2.
export function frontendEnvText({ workspaceId, pipelineId }) {
  const lines = [
    '# Written by scripts/deploy-rayfin.mjs for the FUAM of this tenant. Not a secret, not committed.',
    '# They only build the link that opens the FUAM refresh pipeline (src/lib/flow/fuam.ts).',
  ];
  if (GUID.test(String(workspaceId))) lines.push(`VITE_FUAM_WORKSPACE_ID=${workspaceId}`);
  if (GUID.test(String(pipelineId))) lines.push(`VITE_FUAM_REFRESH_PIPELINE_ID=${pipelineId}`);
  return `${lines.join('\n')}\n`;
}
