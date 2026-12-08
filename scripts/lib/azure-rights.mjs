// What the account that deploys may do in Azure, read from the permissions that Azure lists for it (one entry per role: actions, notActions, dataActions, notDataActions) and set
// against what the deployment does: infra/main.bicep, which scripts/provision.mjs deploys at the subscription level. The preflight says every missing right before anything is
// created, so that they can be asked for at once; the Azure deployment itself would stop at the first one.
//
// What this does not see: deny assignments, Azure Policy, resource locks, the conditions of a role assignment, and roles that are only eligible in Privileged Identity Management and
// not yet activated. Every line of the result that says the rights are there says so, and the one that reports a missing right says the same.

const ARM = 'https://management.azure.com';
const MAX_PAGES = 10;

export const permissionsUrl = (subscription, group) => `${ARM}/subscriptions/${subscription}${group === undefined ? '' : `/resourceGroups/${encodeURIComponent(group)}`}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`;

// What infra/main.bicep creates, as the actions Azure checks, and where each is checked: the deployment starts on the subscription ("subscription"); the rest is done in the resource group
// ("group"), which is created or updated by the deployment itself. The roles that a person holds on the group, when it exists, count for those.
export const NEEDED_RIGHTS = [
  {
    action: 'Microsoft.Resources/deployments/write', scope: 'subscription',
    words: 'Your account cannot start a deployment on this subscription (Microsoft.Resources/deployments/write): ask for Contributor or Owner on the subscription: this template is deployed at the subscription level, so a role on one resource group is not enough',
  },
  { action: 'Microsoft.Resources/subscriptions/resourceGroups/write', scope: 'group', words: 'Your account cannot create the resource group (Microsoft.Resources/subscriptions/resourceGroups/write): ask for Contributor or Owner' },
  { action: 'Microsoft.CognitiveServices/accounts/write', scope: 'group', words: 'Your account cannot create the Microsoft Foundry account (Microsoft.CognitiveServices/accounts/write): ask for Contributor or Owner' },
  { action: 'Microsoft.CognitiveServices/accounts/projects/write', scope: 'group', words: 'Your account cannot create the Foundry project (Microsoft.CognitiveServices/accounts/projects/write): ask for Contributor or Owner' },
  { action: 'Microsoft.CognitiveServices/accounts/deployments/write', scope: 'group', words: 'Your account cannot create the model deployment (Microsoft.CognitiveServices/accounts/deployments/write): ask for Contributor or Owner' },
  {
    action: 'Microsoft.Authorization/roleAssignments/write', scope: 'group',
    words: 'Your account cannot assign roles on this subscription (Microsoft.Authorization/roleAssignments/write): ask for Owner, or Contributor and User Access Administrator',
  },
];

// A pattern of a role: * stands for any characters (also a /), whatever the letter case, and nothing else in it is special. A run of * is one: the pattern comes from a role
// definition that an administrator wrote, and consecutive stars would otherwise make the match take exponential time.
export function actionMatches(pattern, action) {
  if (typeof pattern !== 'string') return false;
  const source = pattern.replace(/\*+/g, '*').split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`, 'i').test(action);
}

const list = (value) => (Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : []);

// An action is allowed when one role has a pattern for it in its actions and no pattern in its own notActions: Azure takes the notActions away from the actions of that role, and
// adds up what the roles are left with, so the exclusions of one role never cancel what another grants.
export function allowedBy(permissions, action) {
  return (Array.isArray(permissions) ? permissions : []).some((role) => role && typeof role === 'object'
    && list(role.actions).some((pattern) => actionMatches(pattern, action)) && !list(role.notActions).some((pattern) => actionMatches(pattern, action)));
}

// The needed rights that the account does not have: those of the subscription are read from its permissions on the subscription, the others from its permissions on the resource group
// when they are known (they include what the subscription gives), else from those on the subscription.
export function missingRights({ subscription, group }) {
  return NEEDED_RIGHTS.filter((right) => !allowedBy(right.scope === 'group' && group ? group : subscription, right.action));
}

const followable = (link) => typeof link === 'string' && link.startsWith(`${ARM}/`);
const firstLine = (error) => String(error instanceof Error ? error.message : error).split('\n')[0].slice(0, 200);

// The permissions at a scope, page after page. Never throws: what could not be read comes back as `problem`; a list that is cut short (a link to another address, or too many pages)
// comes back with what was read and says so in `incomplete`.
export async function readPermissions(request, url) {
  const permissions = [];
  let next = url;
  for (let page = 1; next; page += 1) {
    let answered;
    try {
      answered = await request('GET', next);
    } catch (error) {
      return { problem: `no answer: ${firstLine(error)}` };
    }
    if (answered?.status !== 200) return { problem: `HTTP ${answered?.status}` };
    if (!Array.isArray(answered.json?.value)) return { problem: 'the answer was not a list of permissions' };
    permissions.push(...answered.json.value);
    const link = answered.json.nextLink;
    if (!link) break;
    if (!followable(link)) return { permissions, incomplete: 'a link to another address was not followed' };
    if (page >= MAX_PAGES) return { permissions, incomplete: `more than ${MAX_PAGES} pages` };
    next = link;
  }
  return { permissions };
}

const UNREAD_FIX = 'Look at your roles yourself: Azure portal, the subscription, Access control (IAM), View my access. The deployment needs Owner, or Contributor and User Access Administrator (docs/deployment.md#permissions).';
const NOT_SEEN = 'deny assignments, Azure Policy, locks and the conditions of role assignments are not checked';
const ASK_FIX = 'Ask the owner of the subscription for the rights above, then run again. A role that is only eligible in Privileged Identity Management has to be activated first. '
  + `This reads the roles you hold now: ${NOT_SEEN}, and any of them can still refuse the deployment.`;

// The check `azure-rights`. `request` is the call to Azure Resource Manager of the preflight (method, url). `group` is the resource group of the deployment unless it is known not to
// exist, so that the roles given on it count too. A call that cannot be made is a warning: the deployment finds the rights by itself. A missing right is a failure, and a warning
// with --what-if, which creates nothing but is checked like the deployment.
export async function azureRightsCheck({ request, subscription, group, whatIf = false }) {
  const result = (status, detail, fix) => ({ id: 'azure-rights', label: 'Azure rights', status, detail, ...(fix ? { fix } : {}) });
  const onSubscription = await readPermissions(request, permissionsUrl(subscription));
  if (onSubscription.problem) {
    return result('warn', `your permissions on the subscription could not be read (${onSubscription.problem}): the rights the deployment needs are then found by the deployment itself, which stops at the first one that is missing`, UNREAD_FIX);
  }
  const onGroup = group === undefined ? undefined : await readPermissions(request, permissionsUrl(subscription, group));
  const groupKnown = onGroup && !onGroup.problem;
  const missing = missingRights({ subscription: onSubscription.permissions, group: groupKnown ? onGroup.permissions : undefined });
  const lines = (rights) => rights.map((right) => right.words).join('\n');

  // The rights used inside the group cannot be told from the subscription when the group's own roles could not be read: they are undecided, the others are not.
  const undecided = group !== undefined && onGroup.problem ? missing.filter((right) => right.scope === 'group') : [];
  const decided = missing.filter((right) => !undecided.includes(right));
  const incomplete = onSubscription.incomplete ?? onGroup?.incomplete;

  if (!decided.length && !undecided.length) {
    return result('ok', `your roles allow creating the resource group, the Foundry account, project and model deployment, and assigning the Azure AI User role (read from the roles you hold on the subscription${groupKnown ? ` and on the resource group ${group}` : ''}; ${NOT_SEEN})`);
  }
  if (!decided.length) {
    return result('warn', `your permissions on the resource group ${group} could not be read (${onGroup.problem}), and the roles on the subscription do not give the rights below: they may be given on the group`
      + `\n${lines(undecided)}`, UNREAD_FIX);
  }
  if (incomplete) {
    return result('warn', `your permissions on the ${onSubscription.incomplete ? 'subscription' : 'resource group'} could not be read in full (${incomplete}); what is missing from the part that was read:\n${lines(decided)}`, UNREAD_FIX);
  }
  // `az deployment sub what-if` runs the same permission check as the deployment (its default validation level), so a preview can stop at these rights too: a warning, not a failure.
  if (whatIf) return result('warn', `the preview runs the same permission check as the deployment, and may stop at the rights below:\n${lines(decided)}`, ASK_FIX);
  return result('fail', lines(decided), ASK_FIX);
}
