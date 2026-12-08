#!/usr/bin/env node
// Removes what scripts/provision.mjs and scripts/deploy-rayfin.mjs (or scripts/deploy.mjs, which runs both) created for one environment. Without --yes it only shows what it would delete.
//   node scripts/teardown.mjs --environment cuplanner            (preview)
//   node scripts/teardown.mjs --environment cuplanner --yes      (delete)
// Everything is read from infra/.deployment/<environment>/state.json, and every resource is checked against what the deployment
// recorded before it is deleted, so a stale or edited state file cannot make this delete something else.
import fs from 'node:fs';
import path from 'node:path';
import { az, azureToken, ensureTenant, fabric, isMain, loadState, log, root, statePaths } from './lib/cli.mjs';
import { KUSTO_RESOURCE, dropViewerCommand, isOwner, kustoManagement, ownersOf, signedInPrincipalId } from './lib/capacity-events.mjs';
import { forgetRayfinRecord } from './lib/rayfin.mjs';

const HELP = `Usage: node scripts/teardown.mjs --environment <name> [--yes] [options]

Deletes what the deployment of that environment created. Without --yes nothing is deleted: the plan is printed and the script stops.

  --environment <name>   The environment to remove (default "cuplanner").
  --yes                  Actually delete.
  --delete-workspace     Also delete the Fabric workspace, when the deployment created it. By default only the app item inside it is
                         deleted, because other items you added to that workspace would be lost with it.
  --skip-azure           Keep the resource group (Foundry account, project, model deployment, agent and Skills).
  --skip-entra           Keep the Microsoft Entra app registration of the Capacity Events reader (there is one only when you connected the accelerator), and its Viewer role.
  --skip-fabric          Keep the Rayfin app in Fabric.
  --keep-state           Keep the local deployment state afterwards (it contains the client secret of the Capacity Events reader).

Never deleted: your semantic models and workspaces other than the one the deployment created, FUAM, the Capacity Events accelerator (only the Viewer role that the deployment gave its reader is dropped), an app registration that the deployment did not create and that you do not own, Fabric capacities, and the Azure subscription.
`;

export function parseTeardownArgs(argv) {
  const options = { environment: 'cuplanner' };
  const flags = new Set(['yes', 'delete-workspace', 'skip-azure', 'skip-entra', 'skip-fabric', 'keep-state', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (flags.has(key)) options[camel] = true;
    else if (key === 'environment') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      options.environment = value;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (!/^[a-z0-9]{3,20}$/.test(options.environment)) throw new Error('--environment must be 3-20 lowercase letters or digits.');
  return options;
}

const first = (result) => (result.stderr || result.stdout || '').replace(/\r/g, '').split('\n').filter((line) => line && !/^WARNING/.test(line)).pop() ?? '';
const gone = (result) => /ResourceGroupNotFound|could not be found|does not exist|NotFound|Request_ResourceNotFound/i.test(`${result.stderr}${result.stdout}`);

// What will be deleted, in the order it is deleted, as {id, label, run}. run(deps) returns a short outcome or throws.
export const RELATED_ITEM_TYPES = ['UserDataFunction', 'SQLDatabase'];

// The items of the deployment's workspace that Rayfin created for the app: same name, and only these types (the SQL analytics endpoint goes with its database).
export async function relatedItems(request, workspaceId, itemName, appItemId) {
  const found = [];
  let continuation;
  do {
    const page = await request('GET', `/workspaces/${workspaceId}/items${continuation ? `?continuationToken=${encodeURIComponent(continuation)}` : ''}`);
    if (page.status !== 200 || !Array.isArray(page.json?.value)) throw new Error(`Could not list the items of the Fabric workspace (HTTP ${page.status}).`);
    found.push(...page.json.value.filter((item) => item.displayName === itemName && item.id !== appItemId && RELATED_ITEM_TYPES.includes(item.type)));
    continuation = page.json.continuationToken;
  } while (continuation);
  return found;
}

// Takes the Viewer role of the Capacity Events reader away, before its app registration goes (afterwards nothing can say which principal it was). Best effort: an account that
// is not an administrator of the database is told what to ask for, and the app registration is deleted all the same. Returns what to say.
async function dropViewerRole(app, kusto) {
  let command;
  let answer;
  try {
    command = dropViewerCommand({ database: app.database, clientId: app.clientId, tenantId: app.tenantId });
    answer = await kusto({ queryUri: app.queryUri, database: app.database, csl: command });
  } catch (error) {
    answer = { status: 0, text: error instanceof Error ? error.message : String(error) };
  }
  if (answer.status === 200) return `its Viewer role on the KQL database "${app.database}" was dropped`;
  return `its Viewer role on the KQL database "${app.database}" could not be dropped (${answer.status ? `HTTP ${answer.status}` : answer.text}); an administrator of the database can run:\n    ${command ?? '.drop database [...] viewers (...)'}`;
}

// Whether the signed-in principal owns the app registration, read the way the deployment reads it (lib/capacity-events.mjs) from the raw answers of az that the steps here work with.
// Throws when az cannot say.
function ownsApp(run, appId) {
  const tsv = (args) => {
    const result = run([...args, '-o', 'tsv']);
    if (result.status !== 0) throw new Error(first(result) || `az ${args.slice(0, 3).join(' ')} failed`);
    return String(result.stdout ?? '').trim();
  };
  return isOwner(signedInPrincipalId(tsv), ownersOf(tsv, appId));
}

export function planTeardown(state, options) {
  const steps = [];
  const rayfin = state.rayfin;
  if (!options.skipFabric && rayfin?.workspaceId) {
    if (rayfin.itemId) {
      steps.push({
        id: 'fabric-item', label: `Rayfin app "${rayfin.itemName ?? 'app'}" (${rayfin.itemId}) in Fabric workspace ${rayfin.workspaceId}`,
        run: async ({ fabric: request }) => {
          const result = await request('DELETE', `/workspaces/${rayfin.workspaceId}/items/${rayfin.itemId}`);
          if (result.status === 404) return 'already gone';
          if (result.status >= 300) throw new Error(`Fabric refused to delete the item (HTTP ${result.status}). Delete it in the Fabric portal, or use --delete-workspace.`);
          return 'deleted';
        },
      });
      if (rayfin.itemName) {
        // Rayfin creates the app's database and functions as items of their own, named like the app.
        steps.push({
          id: 'fabric-related', label: `Any SQL database or functions item named "${rayfin.itemName}" still beside the app (Rayfin normally removes them with the app)`,
          run: async ({ fabric: request }) => {
            const found = await relatedItems(request, rayfin.workspaceId, rayfin.itemName, rayfin.itemId);
            if (!found.length) return 'none left';
            const results = [];
            for (const item of found) {
              const result = await request('DELETE', `/workspaces/${rayfin.workspaceId}/items/${item.id}`);
              if (result.status !== 404 && result.status >= 300) throw new Error(`Fabric refused to delete the ${item.type} (HTTP ${result.status}). Delete it in the Fabric portal, or use --delete-workspace.`);
              results.push(item.type);
            }
            return `deleted ${results.join(', ')}`;
          },
        });
      }
    }
    if (rayfin.workspaceCreated && options.deleteWorkspace) {
      steps.push({
        id: 'fabric-workspace', label: `Fabric workspace ${rayfin.workspaceId} (created by the deployment) and everything in it`,
        run: async ({ fabric: request }) => {
          const result = await request('DELETE', `/workspaces/${rayfin.workspaceId}`);
          if (result.status === 404) return 'already gone';
          if (result.status >= 300) throw new Error(`Fabric refused to delete the workspace (HTTP ${result.status}).`);
          return 'deleted';
        },
      });
    }
  }
  if (!options.skipAzure && state.azure?.resourceGroupName) {
    const { resourceGroupName: group, subscription, accountName, location } = state.azure;
    steps.push({
      id: 'azure', label: `Azure resource group ${group} (Foundry account ${accountName ?? '?'}, project, model deployment, agents, Skills) in subscription ${subscription}`,
      run: async ({ az: run, say }) => {
        const shown = run(['group', 'show', '--name', group, '--subscription', subscription, '-o', 'json']);
        if (shown.status !== 0) {
          if (gone(shown)) return 'already gone';
          throw new Error(`Could not read the resource group: ${first(shown)}`);
        }
        const tags = JSON.parse(shown.stdout || '{}').tags ?? {};
        if (tags.workload !== 'ai-capacity-planner' || tags.environment !== options.environment) {
          throw new Error(`The resource group ${group} is not tagged as this deployment's (workload=ai-capacity-planner, environment=${options.environment}), so it is not deleted. Delete it yourself if you are sure.`);
        }
        say('  deleting the resource group (this takes a few minutes)...');
        const removed = run(['group', 'delete', '--name', group, '--subscription', subscription, '--yes']);
        if (removed.status !== 0 && !gone(removed)) throw new Error(`Deleting the resource group failed: ${first(removed)}`);
        // A deleted Foundry account stays soft-deleted, holding its name and model quota, until it is purged.
        if (accountName && location) {
          const deleted = run(['cognitiveservices', 'account', 'list-deleted', '--subscription', subscription, '-o', 'json']);
          const match = deleted.status === 0 ? (JSON.parse(deleted.stdout || '[]')).find((account) => account.name === accountName) : undefined;
          if (match) {
            const purged = run(['cognitiveservices', 'account', 'purge', '--name', accountName, '--resource-group', group, '--location', location, '--subscription', subscription]);
            if (purged.status !== 0) return `deleted; purging the soft-deleted account failed (${first(purged)}): az cognitiveservices account purge --name ${accountName} --resource-group ${group} --location ${location}`;
            return 'deleted and purged';
          }
        }
        return 'deleted';
      },
    });
  }
  if (!options.skipEntra && state.capacityEvents?.clientId) {
    const app = state.capacityEvents;
    const database = app.queryUri && app.database ? app.database : undefined;
    steps.push({
      id: 'entra-capacity-events',
      label: `Microsoft Entra app registration "${app.displayName ?? '?'}" (reader of the Capacity Events accelerator, client id ${app.clientId})${database ? `, after its Viewer role on the KQL database "${database}" is dropped (nothing else in the database is touched)` : '; the KQL database itself is not touched'}`,
      run: async ({ az: run, kusto }) => {
        const shown = run(['ad', 'app', 'show', '--id', app.clientId, '--query', 'displayName', '-o', 'tsv']);
        if (shown.status !== 0) {
          if (gone(shown)) return database ? `already gone; ${await dropViewerRole(app, kusto)}` : 'already gone';
          throw new Error(`Could not read the app registration: ${first(shown)}`);
        }
        if (app.displayName && shown.stdout.trim() !== app.displayName) {
          throw new Error(`The app registration ${app.clientId} is now called "${shown.stdout.trim()}", not "${app.displayName}", so it is not deleted.`);
        }
        const role = database ? await dropViewerRole(app, kusto) : undefined;
        const withRole = (text) => (role ? `${text}; ${role}` : text);
        // What the deployment did not make is deleted only while the signed-in principal owns it: the name that is compared above is one that anybody can give an app registration.
        // A record from before the deployment kept this flag has none, and is decided by ownership too.
        let owned = app.created === true;
        if (!owned) {
          try {
            owned = ownsApp(run, app.clientId);
          } catch (error) {
            throw new Error(withRole(`Could not tell whether the signed-in principal owns the app registration "${app.displayName ?? '?'}" (client id ${app.clientId}), so it is not deleted (${error.message})`));
          }
        }
        if (!owned) return withRole(`left in place, because this deployment did not create the app registration "${app.displayName ?? '?'}" (client id ${app.clientId}) and the signed-in principal does not own it`);
        const removed = run(['ad', 'app', 'delete', '--id', app.clientId]);
        if (removed.status !== 0 && !gone(removed)) throw new Error(`Deleting the app registration failed: ${first(removed)}`);
        return role ? `deleted; ${role}` : 'deleted';
      },
    });
  }
  return steps;
}

export async function teardown(options, deps = {}) {
  const say = deps.log ?? log;
  const state = deps.state ?? loadState(options.environment);
  if (!state.azure && !state.capacityEvents && !state.rayfin) {
    say(`No deployment state was found for the environment "${options.environment}" (${statePaths(options.environment).file}). Nothing to remove.`);
    return { ok: true, results: [] };
  }
  const steps = planTeardown(state, options);
  say(`Environment "${options.environment}" will be removed as follows:`);
  for (const [index, planned] of steps.entries()) say(`  ${index + 1}. ${planned.label}`);
  if (state.rayfin?.workspaceCreated && !options.deleteWorkspace && !options.skipFabric) say(`  (the Fabric workspace ${state.rayfin.workspaceId} was created by the deployment and is kept: add --delete-workspace to delete it too)`);
  if (!steps.length) say('  nothing recorded to delete.');
  if (!options.yes) {
    say('\nNothing was deleted. Run again with --yes to delete the resources above.');
    return { ok: true, results: [], dryRun: true };
  }
  // A resource that cannot be found counts as already deleted, so a sign-in to another tenant (an `az login` since the deployment) must stop the teardown here, before the
  // Fabric items and the app registration of the deployment are mistaken for ones that are gone and the local state, with the only copy of the secret, is removed.
  const checkTenant = () => ensureTenant(state.azure?.tenantId ?? state.capacityEvents?.tenantId, { environment: options.environment, subscription: state.azure?.subscription, read: deps.tenant });
  checkTenant();
  const run = deps.az ?? ((args) => az(args, { allowFailure: true }));
  const request = deps.fabric ?? ((method, route) => fabric(method, route, undefined, { token: azureToken('https://api.fabric.microsoft.com') }));
  const kusto = deps.kusto ?? (({ queryUri, database, csl }) => kustoManagement({ queryUri, database, csl, token: azureToken(KUSTO_RESOURCE) }));
  const results = [];
  for (const [index, planned] of steps.entries()) {
    say(`\n==> ${planned.label}`);
    try {
      // The first step follows the check above. One step can take minutes (the resource group), which is time for an `az login` elsewhere, so each step after it is
      // checked again: the app registrations are the last to go, and another tenant would answer "does not exist" for them.
      if (index > 0) checkTenant();
      const outcome = await planned.run({ az: run, fabric: request, say, kusto });
      results.push({ id: planned.id, ok: true, outcome });
      say(`  ${outcome}`);
    } catch (error) {
      results.push({ id: planned.id, ok: false, outcome: error instanceof Error ? error.message : String(error) });
      say(`  FAILED: ${results.at(-1).outcome}`);
      if (error?.code === 'TENANT_CHANGED') {
        say('  The steps after it were not run.');
        break;
      }
    }
  }
  const ok = results.every((result) => result.ok);
  const complete = ok && !options.skipAzure && !options.skipEntra && !options.skipFabric;
  if (ok && !options.keepState) {
    if (complete) {
      forgetRayfinRecord(state.rayfin?.itemId, deps.rayfinRecord);
      (deps.removeState ?? removeLocalState)(options.environment);
      say(`\nRemoved the local deployment state of "${options.environment}".`);
      if (state.rayfin?.workspaceCreated && !options.deleteWorkspace && !options.skipFabric) {
        say(`The Fabric workspace ${state.rayfin.workspaceId} was kept. With the state gone, this script can no longer delete it: delete it in the Fabric portal (next time, add --delete-workspace to the same run).`);
      }
    } else {
      say('\nSome parts were kept (--skip-*), so the local deployment state was kept too.');
    }
  } else if (!ok) {
    say('\nSome steps failed. The local deployment state was kept so that you can run this again: every step is idempotent.');
  }
  // The Foundry service keeps the data of a deleted project for hours (D-030): a new project with the same name shows it, and answers 404 or 409 for a long time.
  if (ok && results.some((result) => result.id === 'azure')) {
    say(`\nThe Microsoft Foundry service can keep the data of a deleted project for hours, so a new deployment should use another --environment name (for example ${options.environment.slice(0, 19)}2), not "${options.environment}" again.`);
  }
  return { ok, results };
}

function removeLocalState(environment) {
  fs.rmSync(statePaths(environment).dir, { recursive: true, force: true });
  fs.rmSync(path.join(root, 'agent', '.deploy', '.azure', `${environment}-agent`), { recursive: true, force: true });
}

if (isMain(import.meta.url)) {
  (async () => {
    const options = parseTeardownArgs(process.argv.slice(2));
    if (options.help) { console.log(HELP); return; }
    const { ok } = await teardown(options);
    process.exitCode = ok ? 0 : 1;
  })().catch((error) => { console.error(error instanceof Error ? error.message : 'Teardown failed.'); process.exitCode = 1; });
}
