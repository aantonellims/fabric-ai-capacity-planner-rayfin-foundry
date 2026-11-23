// Creates or updates the "Contoso Retail (AI CU demo)" semantic model in the Fabric workspace you name, then refreshes it.
// Usage: node demo-model/deploy.mjs --workspace <id> [--no-refresh | --refresh-only | --delete]
// Needs `az login` (tokens come from the az CLI and are never printed). Safe to re-run: an existing model is updated in place.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_NAME, fabric, fail, findModel, parseArgs, powerbi, sleep, workspaceFrom } from './common.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { flag, option } = parseArgs();
const WORKSPACE_ID = workspaceFrom(option);
const MODEL_DESCRIPTION =
  'Synthetic Import-mode retail star schema (300,000 sales rows) used to demo and test the AI Capacity Planner advisor. Data is generated in Power Query M.';

async function waitForOperation(res, label) {
  const id = res.headers.get('x-ms-operation-id');
  let delay = Math.min(Math.max(Number(res.headers.get('retry-after')) || 2, 1), 5);
  const started = Date.now();
  for (;;) {
    await sleep(delay * 1000);
    const stateRes = await fabric('GET', `/operations/${id}`);
    if (!stateRes.ok) await fail(stateRes, `${label} status`);
    const state = await stateRes.json();
    console.log(`  ${label}: ${state.status}`);
    if (state.status === 'Succeeded') return id;
    if (state.status === 'Failed') throw new Error(`${label} failed: ${JSON.stringify(state.error)}`);
    if (Date.now() - started > 10 * 60_000) throw new Error(`${label} timed out after 10 minutes`);
    delay = Math.min(delay * 1.5, 10);
  }
}

function definitionParts() {
  const files = [join(here, 'definition.pbism')];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.tmdl')) files.push(full);
    }
  };
  walk(join(here, 'definition'));
  return files
    .map((file) => ({
      path: relative(here, file).split('\\').join('/'),
      payload: Buffer.from(readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), 'utf8').toString('base64'),
      payloadType: 'InlineBase64',
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

async function createModel(parts) {
  console.log(`Creating "${MODEL_NAME}" (${parts.length} definition parts)...`);
  const res = await fabric('POST', `/workspaces/${WORKSPACE_ID}/semanticModels`, {
    displayName: MODEL_NAME,
    description: MODEL_DESCRIPTION,
    definition: { format: 'TMDL', parts },
  });
  if (res.status === 200 || res.status === 201) return res.json();
  if (res.status !== 202) await fail(res, 'create');
  const operationId = await waitForOperation(res, 'create');
  const result = await fabric('GET', `/operations/${operationId}/result`);
  if (!result.ok) await fail(result, 'create result');
  return result.json();
}

async function updateModel(id, parts) {
  console.log(`Updating the definition of "${MODEL_NAME}" (${parts.length} definition parts)...`);
  const res = await fabric('POST', `/workspaces/${WORKSPACE_ID}/semanticModels/${id}/updateDefinition`, {
    definition: { format: 'TMDL', parts },
  });
  if (res.status === 200) return;
  if (res.status !== 202) await fail(res, 'update definition');
  await waitForOperation(res, 'update');
}

async function refreshModel(id) {
  console.log('Starting a full refresh...');
  let res;
  for (let attempt = 0; attempt < 12; attempt++) {
    res = await powerbi('POST', `/groups/${WORKSPACE_ID}/datasets/${id}/refreshes`, {
      type: 'Full',
      commitMode: 'transactional',
    });
    // A model that was just created can take a moment to show up in the Power BI API.
    if (res.status !== 404) break;
    await sleep(5000);
  }
  if (res.status !== 202) await fail(res, 'start refresh');
  const refreshId = res.headers.get('x-ms-request-id');

  const started = Date.now();
  let delay = 3;
  let lastStatus = '';
  let detail;
  for (;;) {
    await sleep(delay * 1000);
    const statusRes = await powerbi('GET', `/groups/${WORKSPACE_ID}/datasets/${id}/refreshes/${refreshId}`);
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
  const latest = await powerbi('GET', `/groups/${WORKSPACE_ID}/datasets/${id}/refreshes?$top=1`);
  const entry = latest.ok ? (await latest.json()).value?.[0] : undefined;
  const startTime = entry?.startTime ?? detail.startTime;
  const endTime = entry?.endTime ?? detail.endTime;
  const seconds = startTime && endTime ? Math.round((new Date(endTime) - new Date(startTime)) / 1000) : null;
  console.log(`Refresh ${entry?.status ?? detail.status}: ${seconds === null ? 'duration unknown' : `${seconds} s`} (${startTime} to ${endTime})`);
}

async function main() {
  if (flag('--delete')) {
    const model = await findModel(WORKSPACE_ID);
    if (!model) return console.log(`No semantic model named "${MODEL_NAME}" in workspace ${WORKSPACE_ID}; nothing to delete.`);
    const res = await fabric('DELETE', `/workspaces/${WORKSPACE_ID}/semanticModels/${model.id}`);
    if (!res.ok) await fail(res, 'delete');
    return console.log(`Deleted "${MODEL_NAME}" (${model.id}).`);
  }

  let model = await findModel(WORKSPACE_ID);
  if (flag('--refresh-only')) {
    if (!model) throw new Error(`No semantic model named "${MODEL_NAME}" to refresh. Run without --refresh-only first.`);
  } else {
    const parts = definitionParts();
    if (model) await updateModel(model.id, parts);
    else model = await createModel(parts);
  }
  console.log(`Model id: ${model.id}`);
  console.log(`Workspace id: ${WORKSPACE_ID}`);

  if (!flag('--no-refresh')) await refreshModel(model.id);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
