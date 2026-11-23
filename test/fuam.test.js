import test from 'node:test';
import assert from 'node:assert/strict';
import { FUAM_MODEL_NAME, FUAM_REFRESH_PIPELINE, describeSemanticModel, discoverFuamModel, findRefreshPipeline, frontendEnvText, pickFuamModel, searchSemanticModels } from '../scripts/lib/fuam.mjs';

const WS = 'aaaaaaaa-1111-4111-8111-111111111111';
const WS2 = 'bbbbbbbb-2222-4222-8222-222222222222';
const MODEL = 'cccccccc-3333-4333-8333-333333333333';
const MODEL2 = 'dddddddd-4444-4444-8444-444444444444';
const PIPE = 'eeeeeeee-5555-4555-8555-555555555555';

const source = (extra = {}) => ({ displayName: FUAM_MODEL_NAME, workspaceId: WS, workspaceName: 'FUAM', itemId: MODEL, ...extra });

test('the FUAM core model is the one semantic model with that name, whatever its letter case, and the ids are written in lower case', () => {
  assert.deepEqual(pickFuamModel([source({ displayName: 'fuam_core_sm', workspaceId: WS.toUpperCase(), itemId: MODEL.toUpperCase() }), source({ displayName: 'Other', itemId: MODEL2 })]), {
    fuam: { workspaceId: WS, workspaceName: 'FUAM', modelId: MODEL, modelName: 'fuam_core_sm' },
  });
});

test('no FUAM, or several, is explained with what to do, and a source without real ids is not a match', () => {
  const none = pickFuamModel([]);
  assert.equal(none.fuam, undefined);
  assert.match(none.reason, /No semantic model called FUAM_Core_SM is readable.*fabric-unified-admin-monitoring.*--fuam-workspace-id.*--skip-fuam/s);
  assert.match(pickFuamModel(undefined).reason, /No semantic model/);
  assert.match(pickFuamModel([source({ itemId: 'not-a-guid' })]).reason, /No semantic model/);
  const two = pickFuamModel([source(), source({ workspaceId: WS2, workspaceName: 'Copy', itemId: MODEL2 })]);
  assert.match(two.reason, /More than one semantic model called FUAM_Core_SM.*FUAM \/ FUAM_Core_SM.*Copy \/ FUAM_Core_SM.*--fuam-workspace-id/s);
});

test('the catalog is searched page after page for semantic models only, and a refusal is an error with its status', async () => {
  const bodies = [];
  const request = async (method, route, body) => {
    bodies.push(body);
    return body.continuationToken
      ? { status: 200, json: { value: [{ type: 'SemanticModel', displayName: 'Second', id: MODEL2, hierarchy: { workspace: { id: WS2, displayName: 'B' } } }] } }
      : { status: 200, json: { value: [{ type: 'SemanticModel', displayName: FUAM_MODEL_NAME, id: MODEL, hierarchy: { workspace: { id: WS, displayName: 'A' } } }, { type: 'Report', displayName: FUAM_MODEL_NAME, id: PIPE }], continuationToken: 'more' } };
  };
  const found = await searchSemanticModels(FUAM_MODEL_NAME, request);
  assert.deepEqual(found.map((entry) => entry.displayName), [FUAM_MODEL_NAME, 'Second'], 'the report with the same name is left out');
  assert.deepEqual(found[0], { displayName: FUAM_MODEL_NAME, itemId: MODEL, workspaceId: WS, workspaceName: 'A' });
  assert.deepEqual(bodies[0], { search: FUAM_MODEL_NAME, pageSize: 100 });
  assert.deepEqual(bodies[1], { pageSize: 100, continuationToken: 'more' }, 'the next page does not repeat the search: the continuation token holds it, and Fabric refuses both');
  assert.equal((await discoverFuamModel(async () => ({ status: 200, json: { value: [{ type: 'SemanticModel', displayName: FUAM_MODEL_NAME, id: MODEL, hierarchy: { workspace: { id: WS, displayName: 'A' } } }] } }))).fuam.modelId, MODEL);
  await assert.rejects(() => searchSemanticModels(FUAM_MODEL_NAME, async () => ({ status: 403, json: {} })), /The search of the Fabric catalog failed \(HTTP 403\)/);
  const endless = [];
  await searchSemanticModels(FUAM_MODEL_NAME, async (m, r, body) => { endless.push(body); return { status: 200, json: { value: [], continuationToken: 'again' } }; });
  assert.equal(endless.length, 3, 'at most three pages are read');
});

test('a model that was named by its ids must exist, be readable and be a semantic model', async () => {
  const request = (workspace, item) => async (method, route) => (route.toLowerCase() === `/workspaces/${WS}` ? workspace : item);
  assert.deepEqual(await describeSemanticModel(WS.toUpperCase(), MODEL.toUpperCase(), request({ status: 200, json: { displayName: 'FUAM' } }, { status: 200, json: { type: 'SemanticModel', displayName: 'Core' } })),
    { workspaceId: WS, workspaceName: 'FUAM', modelId: MODEL, modelName: 'Core' }, 'ids given in capitals are used as given and written in lower case');
  await assert.rejects(() => describeSemanticModel(WS, MODEL, request({ status: 404, json: {} }, {})), /workspace .* is not available to this account \(HTTP 404\)/);
  await assert.rejects(() => describeSemanticModel(WS, MODEL, request({ status: 200, json: { displayName: 'FUAM' } }, { status: 403, json: {} })), /is not available in the workspace "FUAM" \(HTTP 403\)/);
  await assert.rejects(() => describeSemanticModel(WS, MODEL, request({ status: 200, json: { displayName: 'FUAM' } }, { status: 200, json: { type: 'Report', displayName: 'A report' } })), /"A report" is a Report, not a semantic model/);
});

test('the refresh pipeline is found by its name over several pages, and not finding it is not an error', async () => {
  const pages = [
    { status: 200, json: { value: [{ displayName: 'Other', id: MODEL }], continuationToken: 'p2' } },
    { status: 200, json: { value: [{ displayName: FUAM_REFRESH_PIPELINE.toLowerCase(), id: PIPE.toUpperCase() }] } },
  ];
  const routes = [];
  assert.equal(await findRefreshPipeline(WS, async (method, route) => { routes.push(route); return pages.shift(); }), PIPE, 'the id is returned in lower case');
  assert.deepEqual(routes, [`/workspaces/${WS}/items?type=DataPipeline`, `/workspaces/${WS}/items?type=DataPipeline&continuationToken=p2`]);
  assert.equal(await findRefreshPipeline(WS, async () => ({ status: 200, json: { value: [] } })), undefined);
  assert.equal(await findRefreshPipeline(WS, async () => ({ status: 403, json: {} })), undefined);
});

test('the settings of the frontend carry the ids that exist and no others, and say they are not secret', () => {
  assert.equal(frontendEnvText({ workspaceId: WS, pipelineId: PIPE }), [
    '# Written by scripts/deploy-rayfin.mjs for the FUAM of this tenant. Not a secret, not committed.',
    '# They only build the link that opens the FUAM refresh pipeline (src/lib/flow/fuam.ts).',
    `VITE_FUAM_WORKSPACE_ID=${WS}`, `VITE_FUAM_REFRESH_PIPELINE_ID=${PIPE}`, '',
  ].join('\n'));
  assert.doesNotMatch(frontendEnvText({ workspaceId: WS }), /PIPELINE/);
  assert.doesNotMatch(frontendEnvText({ workspaceId: 'x', pipelineId: 'y' }), /VITE_/);
});
