import test from 'node:test';
import assert from 'node:assert/strict';
import { FUAM_MODEL_NAME, FUAM_NOT_GIVEN, FUAM_REFRESH_PIPELINE, describeSemanticModel, findFuam, findRefreshPipeline, findSemanticModel, frontendEnvText, fuamHint, searchSemanticModels } from '../scripts/lib/fuam.mjs';

const WS = 'aaaaaaaa-1111-4111-8111-111111111111';
const WS2 = 'bbbbbbbb-2222-4222-8222-222222222222';
const MODEL = 'cccccccc-3333-4333-8333-333333333333';
const MODEL2 = 'dddddddd-4444-4444-8444-444444444444';
const PIPE = 'eeeeeeee-5555-4555-8555-555555555555';

const entry = (displayName, workspaceName, workspaceId = WS) => ({ displayName, workspaceId, workspaceName, itemId: MODEL });

test('what the deployment says when it is not told where FUAM is names the option, the way out and that nothing is looked for by itself', () => {
  assert.match(FUAM_NOT_GIVEN, /--fuam-workspace is needed.*FUAM_Core_SM.*does not look for FUAM by itself.*node scripts\/preflight\.mjs.*--skip-fuam/s);
});

test('a hint tells where FUAM can be read, once for each workspace, and says so when it cannot tell', () => {
  assert.equal(fuamHint([entry('FUAM_Core_SM', 'FUAM'), entry('fuam_core_sm', 'FUAM'), entry('Other', 'Sales')]), 'FUAM_Core_SM is readable with this account in the workspace "FUAM".');
  assert.equal(fuamHint([entry(FUAM_MODEL_NAME, 'FUAM'), entry(FUAM_MODEL_NAME, 'Copy', WS2)]), 'FUAM_Core_SM is readable with this account in the workspaces "FUAM", "Copy".');
  assert.match(fuamHint([entry('Other', 'Sales')]), /^No semantic model called FUAM_Core_SM is readable.*fabric-unified-admin-monitoring.*read access to its core model/s);
  assert.match(fuamHint([]), /^No semantic model called FUAM_Core_SM is readable/);
  assert.match(fuamHint(undefined), /could not be looked up here \(the search of the Fabric catalog failed\)/);
  assert.doesNotMatch(fuamHint(undefined), /No semantic model/, 'a search that failed does not say that there is no FUAM');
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

// A tenant as the Fabric API shows it to the signed-in account: its workspaces and the items of each, listed one to a page so that the paging is shown too. The routes asked are kept.
function tenant({ workspaces = [{ id: WS, displayName: 'FUAM' }, { id: WS2, displayName: 'Sales' }], items = { [WS]: [{ id: MODEL, displayName: 'FUAM_Core_SM', type: 'SemanticModel' }, { id: MODEL2, displayName: 'FUAM_Item_Analyzer_SM', type: 'SemanticModel' }] }, refuse } = {}) {
  const routes = [];
  const page = (all, route) => (route.includes('continuationToken=next')
    ? { status: 200, json: { value: all.slice(1) } }
    : { status: 200, json: { value: all.slice(0, 1), ...(all.length > 1 ? { continuationToken: 'next' } : {}) } });
  const request = async (method, route) => {
    routes.push(route);
    if (refuse?.test(route)) return { status: 403, json: {} };
    if (route === '/workspaces' || route.startsWith('/workspaces?')) return page(workspaces, route);
    const [, id, rest] = /^\/workspaces\/([^/?]+)(.*)$/.exec(route) ?? [];
    const workspace = workspaces.find((entry) => entry.id === id?.toLowerCase());
    if (!workspace) return { status: 404, json: {} };
    if (rest === '') return { status: 200, json: { id: workspace.id, displayName: workspace.displayName } };
    const inside = items[workspace.id] ?? [];
    if (rest.startsWith('/items?type=SemanticModel')) return page(inside.filter((item) => item.type === 'SemanticModel'), route);
    const item = inside.find((entry) => rest.toLowerCase() === `/items/${entry.id}`);
    return item ? { status: 200, json: item } : { status: 404, json: {} };
  };
  return { request, routes };
}

test('a workspace and a model are looked up by their names, whatever the letter case, over every page, and their ids come back in lower case', async () => {
  const { request, routes } = tenant();
  assert.deepEqual(await findSemanticModel({ workspace: ' fuam ', model: 'fuam_core_sm' }, request), { model: { workspaceId: WS, workspaceName: 'FUAM', modelId: MODEL, modelName: 'FUAM_Core_SM' } });
  assert.deepEqual(routes, ['/workspaces', '/workspaces?continuationToken=next', `/workspaces/${WS}/items?type=SemanticModel`, `/workspaces/${WS}/items?type=SemanticModel&continuationToken=next`],
    'every page is read, so that two with the same name are seen');
});

test('a workspace and a model named by their ids are read from those ids, without listing anything, and a name and an id can be mixed', async () => {
  const { request, routes } = tenant();
  const byIds = await findSemanticModel({ workspace: WS.toUpperCase(), model: MODEL.toUpperCase() }, request);
  assert.deepEqual(byIds.model, { workspaceId: WS, workspaceName: 'FUAM', modelId: MODEL, modelName: 'FUAM_Core_SM' });
  assert.deepEqual(routes, [`/workspaces/${WS.toUpperCase()}`, `/workspaces/${WS}/items/${MODEL.toUpperCase()}`], 'the second request uses the id that the first one confirmed, in lower case');
  assert.equal((await findSemanticModel({ workspace: 'FUAM', model: MODEL }, tenant().request)).model.modelId, MODEL, 'the workspace by its name, the model by its id');
  assert.equal((await findSemanticModel({ workspace: WS, model: 'FUAM_Item_Analyzer_SM' }, tenant().request)).model.modelId, MODEL2, 'the workspace by its id, the model by its name');
});

test('what is not found, or not readable, says what to check, and a name that fits two is never picked', async () => {
  const { request } = tenant();
  const reason = async (named, request_ = request) => (await findSemanticModel(named, request_)).reason;
  assert.match(await reason({ workspace: 'Nope', model: 'x' }), /^No workspace called "Nope" is available to this account\. Give its name as the Fabric portal shows it, or its id.*has a role in it\. The least it needs is the Viewer role: an Admin of the workspace adds it \(Manage access\)\.$/);
  assert.equal(await reason({ workspace: 'FUAM', model: 'Nope' }), 'The workspace "FUAM" has no semantic model called "Nope" that this account can read. Its semantic models: FUAM_Core_SM, FUAM_Item_Analyzer_SM.');
  assert.match(await reason({ workspace: MODEL, model: MODEL }), /^The workspace .* is not available to this account \(HTTP 404\)\.$/);
  assert.match(await reason({ workspace: WS, model: WS2 }), /^The item .* is not available in the workspace "FUAM" \(HTTP 404\)\.$/);
  assert.equal(await reason({ workspace: '', model: MODEL }), 'No workspace was named.');
  assert.equal(await reason({ workspace: 'FUAM', model: ' ' }), 'No semantic model was named.');

  const report = tenant({ items: { [WS]: [{ id: MODEL, displayName: 'FUAM_Core_SM', type: 'Report' }] } }).request;
  assert.equal(await reason({ workspace: WS, model: MODEL }, report), 'The item "FUAM_Core_SM" is a Report, not a semantic model.');
  assert.match(await reason({ workspace: 'FUAM', model: 'FUAM_Core_SM' }, report), /^The workspace "FUAM" has no semantic model called "FUAM_Core_SM"/, 'a report with that name is not a model');
  const many = tenant({ items: { [WS]: Array.from({ length: 12 }, (_, index) => ({ id: `0000000${index.toString(16)}-0000-4000-8000-000000000000`, displayName: `Model ${String(index).padStart(2, '0')}`, type: 'SemanticModel' })) } }).request;
  assert.match(await reason({ workspace: 'FUAM', model: 'FUAM_Core_SM' }, many), /Its semantic models: Model 00, .*, Model 09, and 2 more\.$/);

  const twinWorkspaces = tenant({ workspaces: [{ id: WS, displayName: 'FUAM' }, { id: WS2, displayName: 'fuam' }] }).request;
  assert.match(await reason({ workspace: 'FUAM', model: MODEL }, twinWorkspaces), /^More than one workspace is called "FUAM", so none was picked for you; give the id of the one you mean:\n {2}- FUAM \(aaaaaaaa.*\n {2}- fuam \(bbbbbbbb/);
  const twinModels = tenant({ items: { [WS]: [{ id: MODEL, displayName: 'FUAM_Core_SM', type: 'SemanticModel' }, { id: MODEL2, displayName: 'fuam_core_sm', type: 'SemanticModel' }] } }).request;
  assert.match(await reason({ workspace: 'FUAM', model: 'FUAM_Core_SM' }, twinModels), /^More than one semantic model is called "FUAM_Core_SM" in the workspace "FUAM", so none was picked for you.*\(cccccccc.*\(dddddddd/s);
});

test('a list that Fabric refuses is an error with its status, not a model that is missing', async () => {
  await assert.rejects(() => findSemanticModel({ workspace: 'FUAM', model: 'x' }, tenant({ refuse: /^\/workspaces$/ }).request), /Could not list the Fabric workspaces \(HTTP 403\)/);
  await assert.rejects(() => findSemanticModel({ workspace: 'FUAM', model: 'x' }, tenant({ refuse: /items\?type=SemanticModel/ }).request), /Could not list the semantic models of the workspace "FUAM" \(HTTP 403\)/);
});

test('FUAM is named by its workspace, and its core model is FUAM_Core_SM unless the options say otherwise', async () => {
  const { request, routes } = tenant();
  assert.equal((await findFuam({ fuamWorkspace: 'FUAM' }, request)).model.modelName, 'FUAM_Core_SM');
  assert.equal((await findFuam({ fuamWorkspace: 'FUAM', fuamModel: '  ' }, request)).model.modelName, 'FUAM_Core_SM', 'a blank model is the default one');
  assert.equal((await findFuam({ fuamWorkspace: 'FUAM', fuamModel: 'FUAM_Item_Analyzer_SM' }, request)).model.modelId, MODEL2);
  assert.equal((await findFuam({ fuamWorkspace: WS, fuamModel: MODEL }, request)).model.modelId, MODEL);
  routes.length = 0;
  assert.match((await findFuam({}, request)).reason, /No workspace was named/);
  assert.deepEqual(routes, [], 'nothing is asked of Fabric, and nothing is looked for, when no workspace is named');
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
