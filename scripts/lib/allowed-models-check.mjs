// The check of the models a deployment limits the app to (--allowed-models): every id is looked up with the signed-in account, as the app's functions will, and one line is made for
// each: the model's name, its workspace, and the name and state of the capacity that workspace is on. An id that cannot be read is refused with what to do about it. Nothing is
// created. The calls are injected: resolveItems (Fabric IQ, scripts/lib/fabric-iq.mjs), request (the Fabric REST API) and capacities (the list of the capacities the account can see).
import { GUID } from './validate.mjs';

const check = (id, label, status, detail, fix, extra = {}) => ({ id, label, status, detail, ...(fix ? { fix } : {}), ...extra });
const article = (itemType) => {
  const noun = String(itemType).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return `${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun}`;
};
const isSemanticModel = (itemType) => ['semanticmodel', 'dataset'].includes(String(itemType).toLowerCase().replace(/[^a-z]/g, ''));

export const WHERE_THE_ID_IS = 'A model\'s id is the GUID after /semanticmodels/ (or /datasets/) in the address that the Fabric portal shows when you open it; the GUID after /groups/ is its workspace.';
export const NOT_ON_A_CAPACITY = 'The planner sizes Fabric capacities only (F, P and trial SKUs), so a model in a workspace that is not on one (shared capacity, Pro, Premium per user) cannot be planned: leave it out of the list, or move its workspace to a Fabric capacity.';

export async function checkAllowedModels(ids, { resolveItems, request, capacities, progress = () => {} }) {
  progress(`  looking up ${ids.length} semantic model${ids.length === 1 ? '' : 's'} with Fabric IQ ...`);
  const resolved = await resolveItems(ids);
  let capacityList;
  const capacitiesOnce = async () => { capacityList ??= await capacities().catch(() => []); return capacityList; };
  const workspaces = new Map();
  const workspaceOf = async (workspaceId) => {
    if (!workspaces.has(workspaceId)) {
      const answer = await request('GET', `/workspaces/${workspaceId}`).catch(() => ({ status: 0 }));
      workspaces.set(workspaceId, answer.status === 200 ? { name: answer.json?.displayName, capacityId: answer.json?.capacityId } : undefined);
    }
    return workspaces.get(workspaceId);
  };
  const checks = [];
  for (const [index, id] of ids.entries()) {
    const label = 'Allowed model';
    const checkId = `allowed-model-${index + 1}`;
    const answer = resolved.get(id) ?? { kind: 'unavailable', detail: 'no answer' };
    progress(`  checking the allowed model ${id} ...`);
    if (answer.kind === 'missing') {
      checks.push(check(checkId, label, 'fail', `${id} was not found, or this account cannot read it`,
        `${WHERE_THE_ID_IS} The app reads models as the person who deploys, so that person has to be able to open the model: ask its owner for access, or leave the id out.`));
      continue;
    }
    if (answer.kind === 'refused') {
      checks.push(check(checkId, label, 'fail', `Fabric IQ turned this account away (HTTP ${answer.status}), so ${id} could not be looked up`,
        'The app\'s functions call Fabric IQ as the person who deploys, so that person has to be able to use it: sign in again with the account that uses Fabric (az login), and check that Fabric IQ is available to it in your tenant.'));
      continue;
    }
    if (answer.kind !== 'found') {
      checks.push(check(checkId, label, 'warn', `${id} could not be looked up now (${answer.detail})`, 'Run the check again in a minute. A model whose id was copied correctly is not refused by a failure like this.'));
      continue;
    }
    if (!isSemanticModel(answer.itemType)) {
      checks.push(check(checkId, label, 'fail', `${id} is ${article(answer.itemType)}, not a semantic model`,
        `Use the id of the semantic model itself. ${WHERE_THE_ID_IS}`));
      continue;
    }
    if (!answer.workspaceId || !GUID.test(answer.workspaceId)) {
      checks.push(check(checkId, label, 'warn', `${id}: a semantic model this account can read, but Fabric IQ does not say which workspace it is in, so its capacity is not known`));
      continue;
    }
    const workspace = await workspaceOf(answer.workspaceId);
    const item = await request('GET', `/workspaces/${answer.workspaceId}/items/${id}`).catch(() => ({ status: 0 }));
    const name = item.status === 200 && item.json?.displayName ? `"${item.json.displayName}" (${id})` : id;
    if (!workspace) {
      checks.push(check(checkId, label, 'warn', `${name}: a semantic model this account can read, but its workspace cannot be read with this account, so its capacity is not known`,
        'The app does not need it. A role in that workspace would let this check say which capacity the model runs on.'));
      continue;
    }
    if (!workspace.capacityId) {
      checks.push(check(checkId, label, 'fail', `${name} is in the workspace "${workspace.name}", which is not on a Fabric capacity`, NOT_ON_A_CAPACITY));
      continue;
    }
    const capacity = (await capacitiesOnce()).find((candidate) => String(candidate.id).toLowerCase() === String(workspace.capacityId).toLowerCase());
    // The capacity is kept on the check (id and, when it is readable, name and region): the freshness of FUAM's data is asked for the capacities the app will serve, and the region
    // of the accelerator has to be theirs.
    const served = { capacity: { id: String(workspace.capacityId).toLowerCase(), ...(capacity ? { name: capacity.displayName, ...(capacity.region ? { region: capacity.region } : {}) } : {}) } };
    if (!capacity) {
      checks.push(check(checkId, label, 'warn', `${name} in the workspace "${workspace.name}", on the capacity ${workspace.capacityId} (its name and state are not readable with this account)`,
        'This account lists only the capacities it administers or contributes to. The app still works.', served));
      continue;
    }
    const where = `${name} in the workspace "${workspace.name}", on the capacity ${capacity.displayName} (${capacity.sku}, ${capacity.state})`;
    checks.push(capacity.state === 'Active'
      ? check(checkId, label, 'ok', where, undefined, served)
      : check(checkId, label, 'warn', where, 'A capacity that is paused cannot run queries: the planner can read the load from FUAM, but its test queries and value look-ups on this model fail until the capacity is resumed.', served));
  }
  return checks;
}
