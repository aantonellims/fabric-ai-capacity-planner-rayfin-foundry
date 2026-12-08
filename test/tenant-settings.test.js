import test from 'node:test';
import assert from 'node:assert/strict';
import { NOT_NEEDED, TENANT_SETTINGS, readTenantSettings, settingsFor, tenantSettingsCheck, workspaceNamed } from '../scripts/lib/tenant-settings.mjs';

const setting = (settingName, enabled = true, extra = {}) => ({ settingName, title: `title of ${settingName}`, enabled, canSpecifySecurityGroups: true, tenantSettingGroup: 'Group', ...extra });
// Every setting of the table, on, except the two that are expected to be off.
const normal = (changes = {}) => TENANT_SETTINGS.map(({ name, kind }) => setting(name, changes[name]?.enabled ?? kind === 'needed', changes[name] ?? {}));
const answering = (...pages) => {
  const asked = [];
  const request = async (method, route) => {
    asked.push([method, route]);
    const page = pages[Math.min(asked.length - 1, pages.length - 1)];
    if (page instanceof Error) throw page;
    return page;
  };
  request.asked = asked;
  return request;
};
const listed = (settings, more = {}) => ({ status: 200, json: { value: settings, ...more } });
const check = (settings, context = {}) => tenantSettingsCheck({ request: answering(listed(settings)), servicePrincipal: false, creatingWorkspace: true, ...context });

test('the settings are the ones the deployment and the app need, by the names and titles that the admin API gave on 8 December 2026, and two that are expected off; one that is not needed is told apart', () => {
  assert.deepEqual(TENANT_SETTINGS.map(({ name, title, kind }) => [name, title, kind]), [
    ['FabricGAWorkloads', 'Users can create Fabric items', 'needed'],
    ['CreateAppWorkspaces', 'Create workspaces', 'needed'],
    ['DatasetExecuteQueries', 'Semantic Model Execute Queries REST API', 'needed'],
    ['ServicePrincipalAccessPermissionAPIs', 'Service principals can call Fabric public APIs', 'needed'],
    ['ServicePrincipalAccessGlobalAPIs', 'Service principals can create workspaces, connections, and deployment pipelines', 'needed'],
    ['EnforceStrictCspForStaticHostedFabricApps', 'Enforce a strict content security policy for static-hosted Fabric Apps (preview)', 'off-expected'],
    ['ForceEmbeddedOnlyForStaticHostedFabricApps', 'Require authorized embedding for Fabric apps (preview)', 'off-expected'],
  ]);
  assert.deepEqual(NOT_NEEDED.map(({ name, title }) => [name, title]), [['PowerBIMCP', 'Users can use the Power BI Model Context Protocol server endpoints (preview)']]);
  assert.match(NOT_NEEDED[0].why, /Fabric IQ MCP server \(\/v1\/mcp\/fabriciq\).*does not control/);
  const names = (context) => settingsFor(context).map((entry) => entry.name);
  assert.deepEqual(names({ servicePrincipal: false, creatingWorkspace: true }), ['FabricGAWorkloads', 'CreateAppWorkspaces', 'DatasetExecuteQueries', 'EnforceStrictCspForStaticHostedFabricApps', 'ForceEmbeddedOnlyForStaticHostedFabricApps']);
  assert.ok(!names({ creatingWorkspace: false }).includes('CreateAppWorkspaces'), 'a workspace that is given is not created');
  assert.ok(!names({ creatingWorkspace: true, skipFuam: true }).includes('DatasetExecuteQueries'), 'FUAM is not read without FUAM');
  assert.deepEqual(names({ servicePrincipal: true, creatingWorkspace: true }).filter((name) => name.startsWith('ServicePrincipal')), ['ServicePrincipalAccessPermissionAPIs', 'ServicePrincipalAccessGlobalAPIs']);
  assert.deepEqual(names({ servicePrincipal: true, creatingWorkspace: false }).filter((name) => name.startsWith('ServicePrincipal')), ['ServicePrincipalAccessPermissionAPIs'], 'creating workspaces is the other one');
});

test('the setting of the Power BI MCP server is not looked at, since the app calls the Fabric IQ MCP server, which it does not control', async () => {
  const withIt = [...normal(), setting('PowerBIMCP', false)];
  assert.equal((await check(withIt)).status, 'ok');
  assert.ok(!(await check(withIt)).detail.includes('PowerBIMCP'));
});

const NOT_LOOKED = '. Not looked at: "Fabric Apps (preview)", the setting that the Rayfin guide says enables Fabric data apps (its name in the admin API was not read): only the run itself tests it, when it creates the app';

test('read as a Fabric administrator, settings that are on as needed and off as expected are an ok line that says what was compared, and what was not looked at', async () => {
  const result = await check(normal());
  assert.equal(result.id, 'tenant-settings');
  assert.equal(result.label, 'Tenant settings');
  assert.equal(result.status, 'ok');
  assert.equal(result.detail, `read as a Fabric administrator: the 3 settings that are needed are on for the tenant, and the 2 that should be off are off${NOT_LOOKED}`);
  assert.equal(result.fix, undefined);
  const request = answering(listed(normal()));
  await tenantSettingsCheck({ request, servicePrincipal: false, creatingWorkspace: true });
  assert.deepEqual(request.asked, [['GET', '/admin/tenantsettings']]);
});

test('only what was compared is counted: a setting that is not listed, or is off but does not matter, is not said to be on, and a list with none of them says that nothing was checked', async () => {
  const unlisted = await check(normal().filter((entry) => entry.settingName !== 'DatasetExecuteQueries' && !entry.settingName.startsWith('Enforce')));
  assert.equal(unlisted.status, 'ok');
  assert.match(unlisted.detail, /^"Semantic Model Execute Queries REST API" \(DatasetExecuteQueries\) is not in the list that Fabric gave: not checked\nread as a Fabric administrator: the 2 settings that are needed are on for the tenant, and the 1 that should be off is off\. Not looked at: /);
  const irrelevant = await check(normal({ CreateAppWorkspaces: { enabled: false } }), { workspaceExists: async () => true });
  assert.match(irrelevant.detail, /^"title of CreateAppWorkspaces" \(CreateAppWorkspaces\) is off, which does not matter here[^\n]*\nread as a Fabric administrator: the 2 settings that are needed are on for the tenant, and the 2 that should be off are off\. Not looked at: /);
  const nothing = await check([]);
  assert.equal(nothing.status, 'warn');
  assert.match(nothing.detail, /read as a Fabric administrator, but none of the settings that matter is in the list that Fabric gave: nothing was checked$/);
});

test('a setting that stops the deployment and is off for the tenant is a failure that names it by its title and its name, what depends on it, and who turns it on', async () => {
  const off = await check(normal({ CreateAppWorkspaces: { enabled: false } }));
  assert.equal(off.status, 'fail');
  assert.equal(off.detail, '"title of CreateAppWorkspaces" (CreateAppWorkspaces) is off for the tenant: creating the workspace of the app (not needed with --workspace-id)');
  assert.match(off.fix, /^A Fabric administrator turns a setting on in the Fabric admin portal, Tenant settings\./);
  assert.match(off.fix, /docs\/deployment\.md#tenant-settings-the-deployment-and-the-app-need/);
});

test('"Users can create Fabric items" and the Execute Queries API are warnings when off: the first can be turned on for a capacity, the second is not needed by the deployment', async () => {
  const items = await check(normal({ FabricGAWorkloads: { enabled: false } }));
  assert.equal(items.status, 'warn');
  assert.equal(items.detail, '"title of FabricGAWorkloads" (FabricGAWorkloads) is off for the tenant, and an administrator of a capacity can turn it on for theirs, which is not looked at: creating the app (a Rayfin app is a Fabric item)');
  const queries = await check(normal({ DatasetExecuteQueries: { enabled: false } }));
  assert.equal(queries.status, 'warn');
  assert.match(queries.detail, /^"title of DatasetExecuteQueries" \(DatasetExecuteQueries\) is off for the tenant: reading FUAM's history with the Power BI REST API, which the people who use the app need and the deployment itself does not$/);
  assert.match(queries.fix, /^A Fabric administrator turns a setting on/);
  const several = await check(normal({ CreateAppWorkspaces: { enabled: false }, FabricGAWorkloads: { enabled: false }, DatasetExecuteQueries: { enabled: false } }));
  assert.equal(several.status, 'fail');
  assert.equal(several.detail.split('\n').length, 3, 'every one that is off is named in the same run, the failure first');
  assert.match(several.detail.split('\n')[0], /CreateAppWorkspaces\) is off/);
});

test('a setting that is on for some security groups only is a note, never a failure: whether the account is in one of them is not looked at', async () => {
  const groups = [{ graphId: 'g1', name: 'Fabric makers' }, { graphId: 'g2', name: 'Analysts' }];
  const result = await check(normal({ FabricGAWorkloads: { enabledSecurityGroups: groups } }));
  assert.equal(result.status, 'ok');
  assert.match(result.detail, /^"title of FabricGAWorkloads" \(FabricGAWorkloads\) is limited to the security groups Fabric makers, Analysts: the account has to be in one of them \(not checked\)\nread as a Fabric administrator: the 3 settings/);
  const many = await check(normal({ CreateAppWorkspaces: { enabledSecurityGroups: ['a', 'b', 'c', 'd', 'e'].map((name) => ({ graphId: name, name })) } }));
  assert.match(many.detail, /limited to the security groups a, b, c and 2 more: the account has to be in one of them/);
  const excluded = await check(normal({ DatasetExecuteQueries: { excludedSecurityGroups: [{ graphId: 'g', name: 'Contractors' }] } }));
  assert.equal(excluded.status, 'ok');
  assert.match(excluded.detail, /is off for the members of the security groups Contractors: the account must not be in one of them \(not checked\)/);
});

test('a setting that is off for the tenant but can be turned on by a capacity, domain or workspace administrator is a warning, since this cannot see that level', async () => {
  const result = await check(normal({ CreateAppWorkspaces: { enabled: false, delegateToCapacity: true } }));
  assert.equal(result.status, 'warn');
  assert.match(result.detail, /^"title of CreateAppWorkspaces" \(CreateAppWorkspaces\) is off for the tenant, and an administrator of a capacity can turn it on for theirs, which is not looked at: /);
  const lower = await check(normal({ CreateAppWorkspaces: { enabled: false, delegateToDomain: true, delegateToWorkspace: true } }));
  assert.match(lower.detail, /and an administrator of a domain or a workspace can turn it on for theirs/);
  const all = await check(normal({ CreateAppWorkspaces: { enabled: false, delegateToCapacity: true, delegateToDomain: true, delegateToWorkspace: true } }));
  assert.match(all.detail, /an administrator of a capacity, a domain or a workspace can turn it on/);
  const none = await check(normal({ CreateAppWorkspaces: { enabled: false, delegateToCapacity: false, delegateToDomain: false, delegateToWorkspace: false } }));
  assert.equal(none.status, 'fail');
});

test('the two switches of the static-hosted Fabric apps are expected off: on is a warning that says what changes for the app', async () => {
  const csp = await check(normal({ EnforceStrictCspForStaticHostedFabricApps: { enabled: true } }));
  assert.equal(csp.status, 'warn');
  assert.match(csp.detail, /^"title of EnforceStrictCspForStaticHostedFabricApps" \(EnforceStrictCspForStaticHostedFabricApps\) is on: Fabric serves the app with a strict content security policy that cannot be changed/);
  assert.match(csp.detail, /allows Fabric and Power BI addresses and the backend of the app, and blocks requests to other addresses, content from other sources and WebAssembly/);
  assert.match(csp.detail, /A change of the setting takes up to an hour to apply/);
  assert.match(csp.fix, /docs\/deployment\.md#strict-content-security-policy-and-authorized-embedding/);
  const embedded = await check(normal({ ForceEmbeddedOnlyForStaticHostedFabricApps: { enabled: true } }));
  assert.equal(embedded.status, 'warn');
  assert.match(embedded.detail, /is on: the app does not open at its own address, people have to open it inside Fabric/);
  const limited = await check(normal({ EnforceStrictCspForStaticHostedFabricApps: { enabled: true, enabledSecurityGroups: [{ graphId: 'g', name: 'Pilot' }] } }));
  assert.match(limited.detail, /for the security groups Pilot only/);
  const both = await check(normal({ EnforceStrictCspForStaticHostedFabricApps: { enabled: true }, ForceEmbeddedOnlyForStaticHostedFabricApps: { enabled: true } }));
  assert.equal(both.detail.split('\n').length, 2);
  const failing = await check(normal({ EnforceStrictCspForStaticHostedFabricApps: { enabled: true }, CreateAppWorkspaces: { enabled: false } }));
  assert.equal(failing.status, 'fail', 'a failure outranks a warning');
  assert.match(failing.detail.split('\n')[0], /CreateAppWorkspaces\) is off/, 'and comes first');
  assert.match(failing.fix, /Tenant settings\. .*tenant-settings-the-deployment-and-the-app-need\. What changes for the app.*strict-content-security-policy-and-authorized-embedding/, 'both remedies, when both kinds are there');
});

test('the settings of a service principal are looked at only when the deployer is one, and the one that creates workspaces only when a workspace is created', async () => {
  const off = normal({ ServicePrincipalAccessPermissionAPIs: { enabled: false }, ServicePrincipalAccessGlobalAPIs: { enabled: false } });
  assert.equal((await check(off)).status, 'ok', 'a person deploys: these two do not matter');
  const asPrincipal = await check(off, { servicePrincipal: true });
  assert.equal(asPrincipal.status, 'fail');
  assert.equal(asPrincipal.detail.split('\n').length, 2);
  assert.match(asPrincipal.detail, /ServicePrincipalAccessPermissionAPIs\) is off for the tenant: every call of the deployment to the Fabric APIs, which a service principal can only make/);
  assert.match(asPrincipal.detail, /ServicePrincipalAccessGlobalAPIs\) is off for the tenant: creating the workspace of the app, which a service principal can only do/);
  const inWorkspace = await check(off, { servicePrincipal: true, creatingWorkspace: false });
  assert.equal(inWorkspace.detail.split('\n').length, 1, 'only the first: no workspace is created');
});

test('a workspace setting that is off is not a failure when the workspace the deployment would create is already there, and is a warning when that cannot be told', async () => {
  const off = normal({ CreateAppWorkspaces: { enabled: false } });
  const asked = [];
  const there = await check(off, { workspaceExists: async () => { asked.push('looked'); return true; } });
  assert.equal(there.status, 'ok');
  assert.match(there.detail, /^"title of CreateAppWorkspaces" \(CreateAppWorkspaces\) is off, which does not matter here: the workspace of the app is there already, so none is created/);
  assert.deepEqual(asked, ['looked']);
  const absent = await check(off, { workspaceExists: async () => false });
  assert.equal(absent.status, 'fail');
  assert.match(absent.detail, /is off for the tenant: creating the workspace of the app \(not needed with --workspace-id\)/);
  const unknown = await check(off, { workspaceExists: async () => undefined });
  assert.equal(unknown.status, 'warn');
  assert.match(unknown.detail, /whether the workspace of the app is there already could not be told/);
  const never = await check(normal(), { workspaceExists: async () => { throw new Error('not looked at when the setting is on'); } });
  assert.equal(never.status, 'ok');
  const blown = await check(off, { workspaceExists: async () => { throw new Error('boom'); } });
  assert.equal(blown.status, 'warn', 'a lookup that throws is a lookup that could not tell');
});

test('a setting that the list does not hold is said, not guessed', async () => {
  const result = await check(normal().filter((entry) => entry.settingName !== 'CreateAppWorkspaces'));
  assert.equal(result.status, 'ok');
  assert.match(result.detail, /^"Create workspaces" \(CreateAppWorkspaces\) is not in the list that Fabric gave: not checked/);
  const odd = await check([...normal().filter((entry) => entry.settingName !== 'CreateAppWorkspaces'), { settingName: 'CreateAppWorkspaces', title: 'x' }]);
  assert.match(odd.detail, /"x" \(CreateAppWorkspaces\) has no state in the list that Fabric gave: not checked/);
});

test('the names are matched whatever their letter case, and the list is read page after page whichever key holds it', async () => {
  const all = normal({ CreateAppWorkspaces: { enabled: false } }).map((entry) => ({ ...entry, settingName: entry.settingName.toLowerCase() }));
  assert.equal((await check(all)).status, 'fail');
  const first = { status: 200, json: { value: all.slice(0, 1), continuationToken: 'next page/1' } };
  const second = { status: 200, json: { tenantSettings: all.slice(1) } };
  const request = answering(first, second);
  const paged = await tenantSettingsCheck({ request, servicePrincipal: false, creatingWorkspace: true });
  assert.deepEqual(request.asked, [['GET', '/admin/tenantsettings'], ['GET', '/admin/tenantsettings?continuationToken=next%20page%2F1']]);
  assert.equal(paged.status, 'fail', 'the setting on the second page is read');
  let pages = 0;
  const endless = async () => { pages += 1; return { status: 200, json: { value: all.slice(0, 1), continuationToken: `t${pages}` } }; };
  const cut = await tenantSettingsCheck({ request: endless, servicePrincipal: false, creatingWorkspace: true });
  assert.equal(pages, 10, 'the pages are counted');
  assert.equal(cut.status, 'ok', 'what was not read is not said to be off');
  assert.match(cut.detail, /not in the list that Fabric gave: not checked/);
});

test('a workspace is looked for by its name among the pages of the workspaces this account sees, and a list that cannot be read tells nothing', async () => {
  const pages = { '/workspaces': { status: 200, json: { value: [{ displayName: 'Other' }], continuationToken: 'p 2' } }, '/workspaces?continuationToken=p%202': { status: 200, json: { value: [{ displayName: 'AI Capacity Planner' }] } } };
  const request = async (method, route) => pages[route] ?? { status: 404, json: {} };
  assert.equal(await workspaceNamed(request, 'AI Capacity Planner'), true, 'on the second page');
  assert.equal(await workspaceNamed(request, 'ai capacity planner'), false, 'the name as it is, as the deployment looks the workspace up');
  assert.equal(await workspaceNamed(async () => ({ status: 200, json: { value: [{ displayName: 'Other' }] } }), 'AI Capacity Planner'), false);
  assert.equal(await workspaceNamed(async () => ({ status: 403, json: {} }), 'x'), undefined);
  assert.equal(await workspaceNamed(async () => { throw new Error('boom'); }, 'x'), undefined);
});

test('a refusal is normal for a deployer who is not a Fabric administrator: said once, without a cause that is not known, with each name and what exercises it instead', async () => {
  for (const status of [401, 403]) {
    const result = await tenantSettingsCheck({ request: answering({ status, json: { errorCode: 'Forbidden' } }), servicePrincipal: false, creatingWorkspace: true });
    assert.equal(result.status, 'warn');
    assert.match(result.detail, new RegExp(`^not read \\(HTTP ${status}\\): Fabric did not let this account list the tenant settings\\. Only a Fabric administrator can \\(a user's token also needs the scope Tenant\\.Read\\.All\\), or a service principal that the tenant lets call the admin APIs: this account is not one, or its token lacks the scope\\. What exercises each setting instead:\\n`));
    for (const entry of settingsFor({ servicePrincipal: false, creatingWorkspace: true })) assert.ok(result.detail.includes(`\n  - ${entry.title} (${entry.name}): ${entry.testedBy}`), entry.name);
    assert.ok(!result.detail.includes('ServicePrincipalAccess'), 'a person does not need them');
    assert.ok(!result.detail.includes('PowerBIMCP'));
    assert.match(result.fix, /docs\/deployment\.md#tenant-settings-the-deployment-and-the-app-need/);
  }
  const lines = (await tenantSettingsCheck({ request: answering({ status: 403, json: {} }), servicePrincipal: true, creatingWorkspace: true })).detail;
  assert.ok(lines.includes('\n  - Fabric Apps (preview) (the setting that the Rayfin guide says enables Fabric data apps (its name in the admin API was not read)): only the run itself tests it, when it creates the app'), 'the setting whose name is not known is listed, as such');
  assert.ok(lines.includes('(FabricGAWorkloads): only the run itself tests it, when it creates the app'));
  assert.ok(lines.includes('(CreateAppWorkspaces): only the run itself tests it, when it creates the workspace'));
  assert.ok(lines.includes('(DatasetExecuteQueries): the line FUAM data tests it (a warning, and not with --skip-fuam)'));
  assert.ok(lines.includes('(ServicePrincipalAccessPermissionAPIs): every Fabric call of the preflight tests it: the line Fabric capacity or Fabric workspace'));
  assert.ok(lines.includes('(ServicePrincipalAccessGlobalAPIs): only the run itself tests it, when it creates the workspace'));
  assert.ok(lines.includes('): expected off: the app has not been tested with it on; nothing tests it before the run, and its effect shows in the browser'));
  assert.ok(lines.includes('): expected off: the app has not been tested with it on; nothing tests it before the run, and its effect shows when the address of the app is opened'));
  const principal = await tenantSettingsCheck({ request: answering({ status: 403, json: {} }), servicePrincipal: true, creatingWorkspace: false, skipFuam: true });
  assert.ok(principal.detail.includes('(ServicePrincipalAccessPermissionAPIs)') && !principal.detail.includes('(ServicePrincipalAccessGlobalAPIs)') && !principal.detail.includes('(CreateAppWorkspaces)') && !principal.detail.includes('(DatasetExecuteQueries)'));
});

test('a read that fails in any other way is a warning with the same list, and never throws', async () => {
  const cases = [
    [answering({ status: 500, json: {} }), 'HTTP 500'],
    [answering({ status: 429, json: {} }), 'HTTP 429'],
    [answering({ status: 200, json: { value: 'x' } }), 'the answer was not a list of settings'],
    [answering({ status: 200, json: 'not json' }), 'the answer was not a list of settings'],
    [answering(new Error('socket hang up\nat somewhere')), 'no answer: socket hang up'],
  ];
  for (const [request, why] of cases) {
    const result = await tenantSettingsCheck({ request, servicePrincipal: false, creatingWorkspace: true });
    assert.equal(result.status, 'warn', why);
    assert.ok(result.detail.startsWith(`not read (${why}): the tenant settings could not be listed. What exercises each setting instead:\n`), why);
    assert.ok(result.detail.includes('\n  - Create workspaces (CreateAppWorkspaces): only the run itself tests it'), 'the names are listed');
  }
});

test('readTenantSettings reports what could not be read instead of throwing', async () => {
  assert.deepEqual(await readTenantSettings(answering(listed([setting('A')]))), { settings: [setting('A')] });
  assert.deepEqual(await readTenantSettings(answering({ status: 403, json: {} })), { refused: 403 });
  assert.deepEqual(await readTenantSettings(answering({ status: 502, json: {} })), { problem: 'HTTP 502' });
});
