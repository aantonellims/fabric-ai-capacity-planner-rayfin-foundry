// The tenant settings that the deployment and the app depend on, read as the deployer when the deployer may (a Fabric administrator), and otherwise said by what exercises each one:
// the Fabric line of the preflight, the FUAM data line, or only the run itself. The names and titles are those the admin API gave on 8 December 2026
// (GET /v1/admin/tenantsettings); for anything else the guide says it is not a tenant setting but a right on an item. The table of the guide (docs/deployment.md, "Tenant
// settings the deployment and the app need") says the same, and a test keeps the two together.

const MAX_PAGES = 10;
const NEEDED_ANCHOR = 'docs/deployment.md#tenant-settings-the-deployment-and-the-app-need';
const SWITCHES_ANCHOR = 'docs/deployment.md#strict-content-security-policy-and-authorized-embedding';

// kind: "needed" (off for the tenant is a failure, a warning when `offIs` says so or when a lower level can turn it on) or "off-expected" (on is a warning). `when` says whether a run needs it,
// `depends` what stops without it, `testedBy` what exercises it when it cannot be read. `delegated` names who can turn it on for themselves whatever the tenant says, when the admin API
// does not say so itself: "Users can create Fabric items" is managed at both the tenant and the capacity levels (Learn, Enable Microsoft Fabric for your organization).
export const TENANT_SETTINGS = [
  {
    name: 'FabricGAWorkloads', title: 'Users can create Fabric items', kind: 'needed', when: () => true, delegated: 'a capacity', depends: 'creating the app (a Rayfin app is a Fabric item)',
    testedBy: 'only the run itself tests it, when it creates the app',
  },
  {
    name: 'CreateAppWorkspaces', title: 'Create workspaces', kind: 'needed', when: ({ creatingWorkspace }) => creatingWorkspace, depends: 'creating the workspace of the app (not needed with --workspace-id)',
    testedBy: 'only the run itself tests it, when it creates the workspace',
  },
  {
    name: 'DatasetExecuteQueries', title: 'Semantic Model Execute Queries REST API', kind: 'needed', offIs: 'warn', when: ({ skipFuam }) => !skipFuam,
    depends: "reading FUAM's history with the Power BI REST API, which the people who use the app need and the deployment itself does not",
    testedBy: 'the line FUAM data tests it (a warning, and not with --skip-fuam)',
  },
  {
    name: 'ServicePrincipalAccessPermissionAPIs', title: 'Service principals can call Fabric public APIs', kind: 'needed', when: ({ servicePrincipal }) => servicePrincipal,
    depends: 'every call of the deployment to the Fabric APIs, which a service principal can only make', testedBy: 'every Fabric call of the preflight tests it: the line Fabric capacity or Fabric workspace',
  },
  {
    name: 'ServicePrincipalAccessGlobalAPIs', title: 'Service principals can create workspaces, connections, and deployment pipelines', kind: 'needed',
    when: ({ servicePrincipal, creatingWorkspace }) => servicePrincipal && creatingWorkspace, depends: 'creating the workspace of the app, which a service principal can only do',
    testedBy: 'only the run itself tests it, when it creates the workspace',
  },
  {
    name: 'EnforceStrictCspForStaticHostedFabricApps', title: 'Enforce a strict content security policy for static-hosted Fabric Apps (preview)', kind: 'off-expected', when: () => true,
    effect: 'Fabric serves the app with a strict content security policy that cannot be changed. It allows Fabric and Power BI addresses and the backend of the app, and blocks requests to other addresses, '
      + 'content from other sources and WebAssembly. A change of the setting takes up to an hour to apply.',
    testedBy: 'expected off: the app has not been tested with it on; nothing tests it before the run, and its effect shows in the browser',
  },
  {
    name: 'ForceEmbeddedOnlyForStaticHostedFabricApps', title: 'Require authorized embedding for Fabric apps (preview)', kind: 'off-expected', when: () => true,
    effect: 'the app does not open at its own address, people have to open it inside Fabric.',
    testedBy: 'expected off: the app has not been tested with it on; nothing tests it before the run, and its effect shows when the address of the app is opened',
  },
];

// Settings of the list that the app does NOT depend on, although their name suggests it: the guide says so in its table, and the check does not look at them.
export const NOT_NEEDED = [
  {
    name: 'PowerBIMCP', title: 'Users can use the Power BI Model Context Protocol server endpoints (preview)',
    why: 'the app calls the Fabric IQ MCP server (/v1/mcp/fabriciq), which Learn says this setting does not control: it controls the Power BI Model Authoring MCP experience',
  },
];

// A setting that the Rayfin guide installed with the project says a tenant administrator must turn on before users can create Rayfin apps ("Fabric data apps"), under the title "Fabric
// Apps (preview)". Its name in the admin API was not read, and none is guessed: it is not looked at, and the check says so when it reads the settings and finds nothing wrong, and when it
// cannot read them (a line that reports a failure or a warning has other things to say).
export const NOT_LOOKED_AT = {
  title: 'Fabric Apps (preview)',
  why: 'the setting that the Rayfin guide says enables Fabric data apps (its name in the admin API was not read)',
  testedBy: 'only the run itself tests it, when it creates the app',
};

// The settings that a run looks at: { servicePrincipal, creatingWorkspace, skipFuam }.
export const settingsFor = (context) => TENANT_SETTINGS.filter((entry) => entry.when(context));

const firstLine = (error) => String(error instanceof Error ? error.message : error).split('\n')[0].slice(0, 200);

// The list of the tenant settings, page after page. Never throws: { settings } (with `incomplete` when the pages ran out), { refused } for 401 and 403, or { problem }.
export async function readTenantSettings(request) {
  const settings = [];
  let route = '/admin/tenantsettings';
  for (let page = 1; route; page += 1) {
    let answered;
    try {
      answered = await request('GET', route);
    } catch (error) {
      return { problem: `no answer: ${firstLine(error)}` };
    }
    if (answered?.status === 401 || answered?.status === 403) return { refused: answered.status };
    if (answered?.status !== 200) return { problem: `HTTP ${answered?.status}` };
    const list = answered.json?.value ?? answered.json?.tenantSettings;
    if (!Array.isArray(list)) return { problem: 'the answer was not a list of settings' };
    settings.push(...list.filter((entry) => entry && typeof entry === 'object'));
    const token = answered.json.continuationToken;
    if (!token) break;
    if (page >= MAX_PAGES) return { settings, incomplete: true };
    route = `/admin/tenantsettings?continuationToken=${encodeURIComponent(token)}`;
  }
  return { settings };
}

const groupsOf = (list) => (Array.isArray(list) ? list.filter((group) => group && typeof group === 'object') : []);

// Whether a workspace of this name is among those this account can see: true, false, or undefined when the list could not be read.
export async function workspaceNamed(request, name) {
  let route = '/workspaces';
  for (let page = 1; page <= MAX_PAGES * 5; page += 1) {
    let list;
    try { list = await request('GET', route); } catch { return undefined; }
    if (list?.status !== 200 || !Array.isArray(list.json?.value)) return undefined;
    if (list.json.value.some((workspace) => workspace?.displayName === name)) return true;
    if (!list.json.continuationToken) return false;
    route = `/workspaces?continuationToken=${encodeURIComponent(list.json.continuationToken)}`;
  }
  return undefined;
}
function namesOf(groups) {
  const names = groups.map((group) => String(group.name ?? group.graphId ?? 'a group'));
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
}
function levelsOf(entry) {
  const levels = [entry.delegateToCapacity && 'a capacity', entry.delegateToDomain && 'a domain', entry.delegateToWorkspace && 'a workspace'].filter(Boolean);
  return levels.length > 1 ? `${levels.slice(0, -1).join(', ')} or ${levels.at(-1)}` : levels[0];
}

// What one setting of the list says about a run, as { level, line, anchor, counted }. `level` is 'fail', 'warn', 'note' (a line, nothing wrong), 'fine' (as wanted) or 'unseen' (not in the list:
// nothing is said, nothing is counted). `counted` says that the setting was compared with what a run wants, so that only what was read is counted as read.
async function judge(wanted, entry, { workspaceExists }) {
  const label = `"${entry?.title ?? wanted.title}" (${wanted.name})`;
  if (wanted.kind === 'off-expected') {
    if (!entry || typeof entry.enabled !== 'boolean') return { level: 'unseen' };
    if (!entry.enabled) return { level: 'fine', counted: true };
    const only = groupsOf(entry.enabledSecurityGroups);
    return { level: 'warn', line: `${label} is on: ${wanted.effect}${only.length ? ` It is on for the security groups ${namesOf(only)} only.` : ''}`, anchor: SWITCHES_ANCHOR };
  }
  if (!entry) return { level: 'note', line: `${label} is not in the list that Fabric gave: not checked` };
  if (typeof entry.enabled !== 'boolean') return { level: 'note', line: `${label} has no state in the list that Fabric gave: not checked` };
  if (entry.enabled) {
    const only = groupsOf(entry.enabledSecurityGroups);
    if (only.length) return { level: 'note', line: `${label} is limited to the security groups ${namesOf(only)}: the account has to be in one of them (not checked)`, counted: true };
    const except = groupsOf(entry.excludedSecurityGroups);
    if (except.length) return { level: 'note', line: `${label} is off for the members of the security groups ${namesOf(except)}: the account must not be in one of them (not checked)`, counted: true };
    return { level: 'fine', counted: true };
  }
  // Off for the tenant. The workspace that the deployment would create may be there already.
  if (wanted.name === 'CreateAppWorkspaces' && workspaceExists) {
    let there;
    try { there = await workspaceExists(); } catch { there = undefined; }
    if (there === true) return { level: 'note', line: `${label} is off, which does not matter here: the workspace of the app is there already, so none is created` };
    if (there === undefined) return { level: 'warn', line: `${label} is off for the tenant, and whether the workspace of the app is there already could not be told: ${wanted.depends}`, anchor: NEEDED_ANCHOR };
  }
  // A lower level that can turn it on is not looked at: a warning. So is a setting that the deployment itself does not need.
  const levels = levelsOf(entry) ?? wanted.delegated;
  if (levels) return { level: 'warn', line: `${label} is off for the tenant, and an administrator of ${levels} can turn it on for theirs, which is not looked at: ${wanted.depends}`, anchor: NEEDED_ANCHOR };
  return { level: wanted.offIs ?? 'fail', line: `${label} is off for the tenant: ${wanted.depends}`, anchor: NEEDED_ANCHOR };
}

const FIX_NEEDED = `A Fabric administrator turns a setting on in the Fabric admin portal, Tenant settings. Who can change each setting, and what needs it: ${NEEDED_ANCHOR}.`;
const FIX_SWITCHES = `What changes for the app, and what to do: ${SWITCHES_ANCHOR}.`;

// What a deployer who cannot read the settings is told: why, and for each setting what exercises it instead (nothing before the run, for some).
function unread(why, cause, wanted) {
  const lines = [...wanted.map((entry) => `\n  - ${entry.title} (${entry.name}): ${entry.testedBy}`), `\n  - ${NOT_LOOKED_AT.title} (${NOT_LOOKED_AT.why}): ${NOT_LOOKED_AT.testedBy}`].join('');
  return {
    id: 'tenant-settings', label: 'Tenant settings', status: 'warn',
    detail: `not read (${why}): ${cause} What exercises each setting instead:${lines}`,
    fix: `Nothing to do now: a setting that is off makes the step that uses it fail with the message of the API. The guide says what each setting is for and who can change it: ${NEEDED_ANCHOR}.`,
  };
}

const READ_REFUSED = "Fabric did not let this account list the tenant settings. Only a Fabric administrator can (a user's token also needs the scope Tenant.Read.All), or a service principal that the tenant lets call the admin APIs: this account is not one, or its token lacks the scope.";

// The check `tenant-settings`. `request` is the Fabric call of the preflight (method, route). `context` is { servicePrincipal, creatingWorkspace, skipFuam }; `workspaceExists` (optional) tells
// whether the workspace that the deployment would create is there already.
export async function tenantSettingsCheck({ request, servicePrincipal, creatingWorkspace, skipFuam, workspaceExists }) {
  const context = { servicePrincipal: Boolean(servicePrincipal), creatingWorkspace: Boolean(creatingWorkspace), skipFuam: Boolean(skipFuam) };
  const wanted = settingsFor(context);
  const read = await readTenantSettings(request);
  if (read.refused) return unread(`HTTP ${read.refused}`, READ_REFUSED, wanted);
  if (read.problem) return unread(read.problem, 'the tenant settings could not be listed.', wanted);

  const byName = new Map(read.settings.map((entry) => [String(entry.settingName).toLowerCase(), entry]));
  const findings = [];
  for (const entry of wanted) findings.push({ entry, ...await judge(entry, byName.get(entry.name.toLowerCase()), { workspaceExists }) });
  const of = (level) => findings.filter((finding) => finding.level === level);
  const lines = [...of('fail'), ...of('warn'), ...of('note')].map((finding) => finding.line);
  const compared = findings.filter((finding) => finding.counted);
  let status = of('fail').length ? 'fail' : of('warn').length ? 'warn' : 'ok';

  // Only what was compared is counted as read: a setting that is not in the list, or is off but does not matter here, is not "on".
  const on = compared.filter((finding) => finding.entry.kind === 'needed').length;
  const off = compared.filter((finding) => finding.entry.kind === 'off-expected' && finding.level === 'fine').length;
  if (status === 'ok') {
    const parts = [on ? `the ${on} setting${on === 1 ? '' : 's'} that ${on === 1 ? 'is' : 'are'} needed ${on === 1 ? 'is' : 'are'} on for the tenant` : '', off ? `the ${off} that should be off ${off === 1 ? 'is' : 'are'} off` : ''].filter(Boolean);
    if (parts.length) lines.push(`read as a Fabric administrator: ${parts.join(', and ')}. Not looked at: "${NOT_LOOKED_AT.title}", ${NOT_LOOKED_AT.why}: ${NOT_LOOKED_AT.testedBy}`);
    else { status = 'warn'; lines.push('read as a Fabric administrator, but none of the settings that matter is in the list that Fabric gave: nothing was checked'); }
  }
  const result = { id: 'tenant-settings', label: 'Tenant settings', status, detail: lines.join('\n') };
  const fixes = [];
  if (findings.some((finding) => finding.anchor === NEEDED_ANCHOR)) fixes.push(FIX_NEEDED);
  if (findings.some((finding) => finding.anchor === SWITCHES_ANCHOR)) fixes.push(FIX_SWITCHES);
  if (fixes.length) result.fix = fixes.join(' ');
  return result;
}
