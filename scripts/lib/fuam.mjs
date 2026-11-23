// Finding FUAM (Fabric Unified Admin Monitoring), the default source of the planner, in the tenant that is deployed to: its core semantic model (the Rayfin connector `fuamcore`
// reads it as the signed-in user) and the pipeline that refreshes it (the app links to it). FUAM itself is not deployed from here: it is a prerequisite, deployed with its own
// notebook (https://github.com/microsoft/fabric-toolbox/tree/main/monitoring/fabric-unified-admin-monitoring).
import { GUID, fabric } from './cli.mjs';

export const FUAM_MODEL_NAME = 'FUAM_Core_SM';
export const FUAM_REFRESH_PIPELINE = 'Load_Capacity_Metrics_E2E';
export const FUAM_URL = 'https://github.com/microsoft/fabric-toolbox/tree/main/monitoring/fabric-unified-admin-monitoring';

const sameName = (left, right) => String(left ?? '').trim().toLowerCase() === String(right ?? '').trim().toLowerCase();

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

const listed = (sources) => sources.map((source) => `  - ${source.workspaceName ?? '?'} / ${source.displayName} (workspace ${source.workspaceId}, model ${source.itemId})`).join('\n');

// The one FUAM core model among the sources the signed-in account can read. Says what to do when there is none or more than one.
export function pickFuamModel(sources) {
  const matches = (sources ?? []).filter((source) => sameName(source.displayName, FUAM_MODEL_NAME) && GUID.test(String(source.workspaceId)) && GUID.test(String(source.itemId)));
  if (matches.length === 1) {
    const [source] = matches;
    return { fuam: { workspaceId: source.workspaceId.toLowerCase(), workspaceName: source.workspaceName, modelId: source.itemId.toLowerCase(), modelName: source.displayName } };
  }
  if (matches.length > 1) {
    return { reason: `More than one semantic model called ${FUAM_MODEL_NAME} is readable with this account, so none was picked for you:\n${listed(matches)}\nChoose one with --fuam-workspace-id and --fuam-model-id.` };
  }
  return {
    reason: `No semantic model called ${FUAM_MODEL_NAME} is readable with this account. The planner reads the capacity's load from FUAM, which has to be deployed in the tenant first (${FUAM_URL}), `
      + 'and the account that deploys the app needs read access to its core model. If FUAM is deployed under another name, give the ids with --fuam-workspace-id and --fuam-model-id; to deploy without FUAM (the app then reads the Capacity Metrics model or takes numbers by hand), use --skip-fuam.',
  };
}

// Searches the Fabric catalog and picks the FUAM core model.
export async function discoverFuamModel(request = fabric) {
  return pickFuamModel(await searchSemanticModels(FUAM_MODEL_NAME, request));
}

// Checks an item that was named by its ids: it exists, it is a semantic model, and it is readable with this account. Returns its names.
export async function describeSemanticModel(workspaceId, modelId, request = fabric) {
  const workspace = await request('GET', `/workspaces/${workspaceId}`);
  if (workspace.status !== 200) throw new Error(`The workspace ${workspaceId} is not available to this account (HTTP ${workspace.status}).`);
  const item = await request('GET', `/workspaces/${workspaceId}/items/${modelId}`);
  if (item.status !== 200) throw new Error(`The item ${modelId} is not available in the workspace "${workspace.json.displayName}" (HTTP ${item.status}).`);
  if (item.json?.type !== 'SemanticModel') throw new Error(`The item "${item.json?.displayName}" is a ${item.json?.type}, not a semantic model.`);
  return { workspaceId: workspaceId.toLowerCase(), workspaceName: workspace.json.displayName, modelId: modelId.toLowerCase(), modelName: item.json.displayName };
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
