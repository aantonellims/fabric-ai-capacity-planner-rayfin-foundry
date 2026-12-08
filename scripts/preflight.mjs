#!/usr/bin/env node
// Checks everything the deployment needs before it creates anything, and says how to fix what is missing.
//   node scripts/preflight.mjs --subscription <id> [--fuam-workspace <name|id> | --skip-fuam] [--capacity-name <name> | --capacity-id <guid> | --workspace-id <guid>] [options]
// It accepts the options of scripts/deploy.mjs (see its --help), which cover both steps (scripts/provision.mjs and scripts/deploy-rayfin.mjs), and only reads: it never creates or changes a resource.
import fs from 'node:fs';
import path from 'node:path';
import { arm, azureToken, exec, fabric, GUID, isMain, log, root, sameTenant, tenantLogin, tenantSelect } from './lib/cli.mjs';
import { KUSTO_RESOURCE, acceleratorRegionCheck, capacityEventsProblems } from './lib/capacity-events.mjs';
import { projectFolderProblem, shapeProblems } from './lib/validate.mjs';
import { ALLOW_ALL_WARNING, ALLOW_LIST_NOT_GIVEN, allowListProblems, describeAllowList, parseAllowedModels } from './lib/allowlist.mjs';
import { checkAllowedModels } from './lib/allowed-models-check.mjs';
import { azureRightsCheck } from './lib/azure-rights.mjs';
import { tenantSettingsCheck, workspaceNamed } from './lib/tenant-settings.mjs';
import { resolveFabricItems } from './lib/fabric-iq.mjs';
import { POWER_BI_RESOURCE, checkFuamFreshness, executeQuery } from './lib/fuam-freshness.mjs';
import {
  DEFAULT_CAPACITY, DEFAULT_MODEL, MIN_CAPACITY, MODELS, RETIREMENT_WARNING_DAYS, deploymentNameFor, isListedModel, modelsWithQuota, movesToAnotherDeployment, quotaWays, regionsWithQuota, retirementOf,
  unlistedModelProblem,
} from './lib/model.mjs';
import { FUAM_MODEL_NAME, FUAM_URL, findFuam, fuamHint, searchSemanticModels } from './lib/fuam.mjs';
import { KEYTAR_PROBLEM, keytarProblemIn } from './lib/rayfin.mjs';

export const MIN_AZD = [1, 37, 0];
export const MIN_AZ = [2, 50, 0];
// The Rayfin CLI declares these Node.js lines in its engines field. Newer ones are allowed with a warning: the CLI and the app's build
// are not declared to support them, but they have not been seen to fail.
export const SUPPORTED_NODE_MAJORS = [20, 22, 24];
// Vite 8, which builds the app, declares ^20.19.0 || >=22.12.0: an older 20.x or 22.x passes the CLI's own engines check and then fails in the build.
// NODE_FLOORS of the notebook repeats these floors (test/deploy-notebook.test.js keeps the two equal).
export const NODE_FLOORS = { 20: [20, 19, 0], 22: [22, 12, 0], 24: [24, 0, 0] };

// How to get a Node.js that the project supports, said when the one found is older. docs/deployment.md#tools says the same (a test keeps them equal).
export const NODE_HELP = [
  'Install Node.js 24 (or 22.12 or newer, or 20.19 or newer), open a new terminal and check it with: node --version',
  '  Windows: the installer for v24 from https://nodejs.org/en/download, or: winget install OpenJS.NodeJS.LTS (the current LTS, which can be newer than 24: that works, with a warning)',
  '  macOS:   the installer for v24 from https://nodejs.org/en/download, or: brew install node@24 (then put "$(brew --prefix node@24)/bin" first on your PATH)',
  '  Linux:   the binaries for v24 from https://nodejs.org/en/download, or nvm (https://github.com/nvm-sh/nvm): nvm install 24, or the NodeSource packages of your distribution',
].join('\n');
// Fabric capacities that can host Fabric items: F (and trial) SKUs and P1-P5. Power BI Embedded (A, EM) and Premium Per User (PP) cannot.
export const ELIGIBLE_SKU = /^(F\d+|FT\d+|P[1-5])$/i;

export const parseVersion = (text) => {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
};
export const atLeast = (version, minimum) => {
  if (!version) return false;
  for (let i = 0; i < 3; i++) if (version[i] !== minimum[i]) return version[i] > minimum[i];
  return true;
};
const nodeMajor = (version) => Number(String(version).replace(/^v/, '').split('.')[0]);
export const nodeSupported = (version = process.versions.node) => {
  const floor = NODE_FLOORS[nodeMajor(version)];
  return floor !== undefined && atLeast(parseVersion(version), floor);
};
export const nodeNewer = (version = process.versions.node) => nodeMajor(version) > Math.max(...SUPPORTED_NODE_MAJORS);

const check = (id, label, status, detail, fix) => ({ id, label, status, detail, ...(fix ? { fix } : {}) });

// ---------- Fabric capacity ----------
export const eligibleCapacities = (capacities) => capacities.filter((capacity) => capacity.state === 'Active' && ELIGIBLE_SKU.test(String(capacity.sku)));

export const describeCapacity = (capacity) => `${capacity.displayName} (${capacity.sku}, ${capacity.region})`;
const listedCapacities = (capacities) => [...capacities]
  .sort((a, b) => String(a.displayName).localeCompare(String(b.displayName)) || String(a.id).localeCompare(String(b.id)))
  .map((capacity) => `  - ${describeCapacity(capacity)} ${capacity.id}`).join('\n');

// The capacity that --capacity-name names: the same name, whatever the letter case. Says what is wrong when there is none, more than one, or it cannot host the app.
export function findCapacityByName(capacities, name) {
  const wanted = String(name).trim().toLowerCase();
  const matches = capacities.filter((capacity) => String(capacity.displayName).trim().toLowerCase() === wanted);
  if (matches.length > 1) return { reason: `More than one Fabric capacity is called "${name}"; choose one by its id with --capacity-id:\n${listedCapacities(matches)}` };
  if (!matches.length) {
    const usable = eligibleCapacities(capacities);
    return { reason: `No Fabric capacity you can use is called "${name}".${usable.length ? ` The ones that can be used are:\n${listedCapacities(usable)}` : ''}` };
  }
  const [capacity] = matches;
  if (!ELIGIBLE_SKU.test(String(capacity.sku))) return { reason: `${capacity.displayName} is ${capacity.sku}, which cannot host Fabric items. Use an F2+, trial or P1+ capacity.` };
  if (capacity.state !== 'Active') return { reason: `${capacity.displayName} is ${capacity.state}. Resume it in the Azure portal, then run again.` };
  return { capacity };
}

export async function listCapacities(request = fabric) {
  const all = [];
  let continuation;
  do {
    const page = await request('GET', `/capacities${continuation ? `?continuationToken=${encodeURIComponent(continuation)}` : ''}`);
    if (page.status !== 200 || !Array.isArray(page.json?.value)) throw new Error(`Could not list Fabric capacities (HTTP ${page.status}).`);
    all.push(...page.json.value);
    continuation = page.json.continuationToken;
  } while (continuation);
  return all;
}

// Picks the capacity for a new workspace when neither --capacity-id nor --capacity-name was given: the only active one the caller can use.
export function pickCapacity(capacities) {
  const usable = eligibleCapacities(capacities);
  if (usable.length === 1) return { capacity: usable[0] };
  if (usable.length > 1) return { reason: `More than one Fabric capacity is active and usable, so none was picked for you:\n${listedCapacities(usable)}` };
  const paused = capacities.filter((capacity) => ELIGIBLE_SKU.test(String(capacity.sku)));
  return {
    reason: paused.length
      ? `Your Fabric capacities are paused (state Inactive): ${paused.map((capacity) => capacity.displayName).join(', ')}. Resume one in the Azure portal, then run again.`
      : 'No Fabric capacity (F SKU, trial or P1+) is available to you. Start a Fabric trial or create an F2 capacity, and make sure you are a capacity contributor (a capacity administrator adds you: Fabric admin portal, Capacity settings, the capacity, Contributor permissions).',
  };
}

export async function discoverCapacity({ fabric: request = fabric } = {}) {
  return pickCapacity(await listCapacities(request));
}

// ---------- resource group ----------
// A resource group is this deployment's own when it carries the tags the template puts on it. Teardown deletes a group on the same evidence, with everything in it.
export const RESOURCE_WORKLOAD = 'ai-capacity-planner';
export const ownsResourceGroup = (tags, environment) => tags?.workload === RESOURCE_WORKLOAD && tags?.environment === environment;

// What az says about a resource group: its tags when it exists, that it does not, or why that could not be told.
export function lookUpResourceGroup(run, name, subscription) {
  const shown = run('az', ['group', 'show', '--name', name, '--subscription', subscription, '-o', 'json']);
  if (shown.status === 0) return { exists: true, tags: JSON.parse(shown.stdout || '{}').tags ?? {} };
  const reason = String(shown.stderr || '').replace(/\r/g, '').split('\n').find((line) => line.trim() && !/^WARNING/.test(line)) || shown.error?.message || 'az group show failed';
  return /ResourceGroupNotFound|could not be found/i.test(reason) ? { exists: false } : { error: reason };
}

// ---------- model quota ----------
// What is worth saying about the model before its quota: that it is not one the project deploys (deploy.mjs refuses it before this runs; the preflight on its own says so), that its
// validation is pending, and that its retirement is near or past (the date is from lib/model.mjs; Azure serves a retired version with 410 Gone).
export function modelNotes(model, now = Date.now()) {
  if (!isListedModel(model)) return [check('model', 'Model', 'fail', `${model} is not a model this project deploys`, unlistedModelProblem(model))];
  const notes = [];
  if (!MODELS[model].validated) {
    notes.push(check('model', 'Model', 'warn', `${model}: its validation is pending, the evals of this repository were run on ${DEFAULT_MODEL}, not on it`,
      `Use --model ${DEFAULT_MODEL} (notebook: model = "${DEFAULT_MODEL}") for the behavior that was validated, or go on and read the Advisor's answers with that in mind.`));
  }
  const retirement = retirementOf(model, now);
  if (retirement && retirement.daysLeft <= RETIREMENT_WARNING_DAYS) {
    notes.push(check('model-retirement', 'Model', 'warn',
      retirement.daysLeft < 0 ? `${model} was retired on ${retirement.date}: Azure no longer serves it` : `${model} retires on ${retirement.date} (in ${retirement.daysLeft} days)`,
      'After that date the deployment answers 410 Gone and the Advisor stops answering. Plan the move to another model: docs/deployment.md#model-retirement.'));
  }
  return notes;
}

// ---------- model quota ----------
// A capacity that was not chosen (adjustable) is lowered to the quota that is free, as long as the app still works with it; a capacity that was chosen is never changed,
// and a refusal says what to do. The result of a lowered one carries the capacity to deploy.
// `existing` is the capacity of the model deployment that this run updates, when it is already in Azure: the usage counts it, so it is free for this run, and a capacity
// that was not chosen stays what it is, as a rerun with the local record does.
export function quotaCheck(usages, { model, capacity, sku = 'GlobalStandard', location, adjustable = false, existing = 0, others }) {
  const row = (usages ?? []).find((usage) => usage?.name?.value === `OpenAI.${sku}.${model}`);
  if (!row) {
    return check('quota', 'Model quota', 'warn', `no ${sku} quota is listed for ${model} in ${location}; the deployment fails if the model is not offered there`,
      `Pick a region and model that are offered: az cognitiveservices usage list --location ${location} -o table`);
  }
  if (adjustable && existing > 0) {
    return {
      ...check('quota', 'Model quota', 'ok', `${model} ${sku} in ${location}: the model deployment is already in place with ${existing} (thousand tokens per minute), and this run keeps it`,
        `To change it, give --model-capacity <n> (the quota that is free for it is ${Number(row.limit) - Number(row.currentValue) + existing}).`),
      capacity: existing,
    };
  }
  const free = Number(row.limit) - Number(row.currentValue) + existing;
  const asked = Number(capacity);
  const detail = `${model} ${sku} in ${location}: ${free} of ${row.limit} (thousand tokens per minute) free${existing ? `, counting the ${existing} that its deployment holds` : ''}, ${capacity} requested`;
  const tooLittle = `below the ${MIN_CAPACITY} that one conversation at a time needs: a busy minute is turned away, and the harness does not repeat the call (the Advisor says so and the admin asks again)`;
  if (free >= asked) {
    return asked < MIN_CAPACITY
      ? check('quota', 'Model quota', 'warn', `${detail}, ${tooLittle}`, `Use --model-capacity ${Math.min(free, DEFAULT_CAPACITY)} for a run without that, or ask for more quota in the Azure portal (Quotas).`)
      : check('quota', 'Model quota', 'ok', detail);
  }
  if (adjustable && free >= MIN_CAPACITY) {
    return {
      ...check('quota', 'Model quota', 'warn', `${model} ${sku} in ${location}: ${free} of ${row.limit} (thousand tokens per minute) free; ${capacity} is recommended, so the deployment will use ${free}`,
        `A conversation still works, one at a time: a call that the deployment turns away is not repeated, and the admin asks again. For the full ${capacity}, ask for more quota in the Azure portal (Quotas) and deploy again.`),
      capacity: free,
    };
  }
  const ways = quotaWays({ model, location, others });
  if (adjustable) {
    return check('quota', 'Model quota', 'fail', detail,
      `${free} is free and the advisor needs at least ${MIN_CAPACITY}. ${ways}${free > 0 ? ` Or accept that a busy minute is turned away (the harness does not repeat the call) with --model-capacity ${free}.` : ''}`);
  }
  return check('quota', 'Model quota', 'fail', detail, `${free > 0 ? `Use --model-capacity ${free} (or less). ` : ''}${ways}`);
}

// The model deployment of this run in the list that Azure gives for a Foundry account: the one with its name, when it runs the model asked for. Its capacity is in thousand
// tokens per minute.
export function findModelDeployment(deployments, { deployment, model }) {
  const found = Array.isArray(deployments) ? deployments.find((entry) => entry?.name === deployment) : undefined;
  if (!found || (found.properties?.model?.name && found.properties.model.name !== model)) return undefined;
  const capacity = Number(found.sku?.capacity);
  return Number.isFinite(capacity) && capacity > 0 ? { name: found.name, capacity } : undefined;
}

// What Azure already holds for the model deployment of this run, found by looking in the resource group of the environment. The local record says the same, but a rerun from
// a new notebook session, or from another machine, has none, and would take the deployment for a new one: it would count the quota the deployment holds as used, lower its
// capacity to what is left, or stop for want of quota. Nothing found, or a call that fails, is "not there": the run then goes on as for a first deployment.
export function lookUpModelDeployment(run, { subscription, resourceGroup, foundryName, deployment, model }) {
  const read = (args) => {
    try {
      const answer = run('az', [...args, '--resource-group', resourceGroup, ...(subscription ? ['--subscription', subscription] : []), '-o', 'json']);
      return answer.status === 0 ? JSON.parse(answer.stdout || 'null') : undefined;
    } catch {
      return undefined;
    }
  };
  const listed = foundryName ? undefined : read(['cognitiveservices', 'account', 'list']);
  const accounts = foundryName ? [foundryName] : (Array.isArray(listed) ? listed : []).map((entry) => entry?.name).filter(Boolean);
  for (const account of accounts) {
    const found = findModelDeployment(read(['cognitiveservices', 'account', 'deployment', 'list', '--name', account]), { deployment, model });
    if (found) return { account, ...found };
  }
  return undefined;
}

// ---------- the checks ----------
const defaultRun = (command, args) => exec(command, args, { allowFailure: true });

export async function runPreflight(options, deps = {}) {
  const run = deps.run ?? defaultRun;
  const request = deps.fabric ?? fabric;
  const pause = deps.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  // A line for each check as it starts: some of them take a minute (the first call to Microsoft Graph, the quota of a region), and a run that says nothing looks stuck.
  const progress = deps.progress ?? (() => {});
  const checks = [];
  const phases = {
    azure: !options.skipAzure,
    agents: !options.skipAgents && !options.whatIf,
    rayfin: !options.skipRayfin && !options.whatIf,
  };
  const attempt = async (id, label, body) => {
    progress(`  checking ${label} ...`);
    try {
      checks.push(await body());
    } catch (error) {
      checks.push(check(id, label, 'fail', error instanceof Error ? error.message.split('\n')[0] : String(error)));
    }
  };
  const json = (command, args) => {
    const result = run(command, [...args, '-o', 'json']);
    if (result.status !== 0) throw new Error((result.stderr || result.error?.message || `${command} failed`).replace(/\r/g, '').split('\n').filter((line) => line && !/^WARNING/.test(line)).pop() ?? `${command} failed`);
    return JSON.parse(result.stdout || 'null');
  };
  // The first call to Microsoft Graph on a new sign-in sometimes fails once (twice seen, on a machine that then answered every later call): ask again, twice, before blaming the sign-in.
  const graph = async (args) => {
    let answer = run('az', args);
    for (let again = 0; again < 2 && answer.status !== 0; again += 1) {
      await pause(3000);
      answer = run('az', args);
    }
    return answer;
  };

  await attempt('node', 'Node.js', async () => {
    const shown = `v${nodeVersion.replace(/^v/, '')}`;
    if (nodeSupported(nodeVersion)) return check('node', 'Node.js', 'ok', shown);
    if (nodeNewer(nodeVersion)) return check('node', 'Node.js', 'warn', `${shown} is newer than the versions the Rayfin CLI declares support for (20, 22, 24)`, 'Continue; if the Rayfin step fails, install Node.js 24 LTS from https://nodejs.org and run again.');
    return check('node', 'Node.js', 'fail', `${shown} is not supported by the Rayfin CLI and the app's build (needs 20.19 or newer 20.x, 22.12 or newer 22.x, or 24)`, NODE_HELP);
  });

  // A line only when there is something to say: every step runs from the project folder through cmd.exe on Windows, and some folders break that (see projectFolderProblem).
  const folderProblem = projectFolderProblem(deps.projectDir ?? root, deps.platform);
  if (folderProblem) checks.push(check('folder', 'Project folder', 'fail', folderProblem.problem, folderProblem.fix));

  let account;
  await attempt('az', 'Azure CLI', async () => {
    const result = run('az', ['version', '-o', 'json']);
    if (result.status !== 0 || result.error) return check('az', 'Azure CLI', 'fail', 'az was not found', 'Install the Azure CLI: https://learn.microsoft.com/cli/azure/install-azure-cli');
    const version = parseVersion(JSON.parse(result.stdout || '{}')['azure-cli']);
    return atLeast(version, MIN_AZ)
      ? check('az', 'Azure CLI', 'ok', version.join('.'))
      : check('az', 'Azure CLI', 'fail', `${version?.join('.') ?? 'unknown version'} found, ${MIN_AZ.slice(0, 2).join('.')} or newer required`, 'Update it: az upgrade');
  });
  if (checks.at(-1)?.status === 'fail') return summarize(checks);

  await attempt('login', 'Azure sign-in', async () => {
    try {
      account = json('az', ['account', 'show']);
    } catch {
      return check('login', 'Azure sign-in', 'fail', 'not signed in', 'Run: az login   (add --tenant <tenant id> if you work in several tenants)');
    }
    return check('login', 'Azure sign-in', 'ok', `${account.user?.name ?? 'unknown account'} (tenant ${account.tenantId})`);
  });
  if (checks.at(-1)?.status === 'fail') return summarize(checks);

  // The Azure CLI sends its calls to Microsoft Entra and to Fabric, and takes its tokens, for the tenant of its default subscription, not of the one that was asked about.
  // With another account as the default (several accounts on one machine) the checks below would be made against that tenant: they could report capacities that are not
  // the ones the deployment will use. The deployment scripts select the subscription before they run this; run on its own, it says so and stops here.
  let wrongTenant = false;
  if (options.subscription) {
    await attempt('subscription', 'Subscription', async () => {
      let subscription;
      try {
        subscription = json('az', ['account', 'show', '--subscription', options.subscription]);
      } catch {
        return check('subscription', 'Subscription', 'fail', `${options.subscription} is not available to ${account.user?.name}`,
          'List yours with: az account list -o table   (and az login --tenant <tenant id> if it is in another tenant)');
      }
      if (subscription.state !== 'Enabled') return check('subscription', 'Subscription', 'fail', `${subscription.name} is ${subscription.state}`, 'Choose an enabled subscription.');
      if (subscription.tenantId && account.tenantId && !sameTenant(subscription.tenantId, account.tenantId)) {
        wrongTenant = true;
        return check('subscription', 'Subscription', 'fail',
          `${subscription.name} (${subscription.id}) is in the tenant ${subscription.tenantId}, but the default subscription of the Azure CLI is in the tenant ${account.tenantId} (${account.user?.name ?? 'unknown account'}): the checks of Microsoft Entra and Fabric would be made there`,
          `${tenantSelect(options.subscription)}   (or, if "az account list" no longer shows it: ${tenantLogin(subscription.tenantId)}), then run this again`);
      }
      return check('subscription', 'Subscription', 'ok', `${subscription.name} (${subscription.id})`);
    });
  } else {
    checks.push(check('subscription', 'Subscription', 'warn', `none given; the default is ${account.name}`, 'Pass --subscription <id> to deploy.'));
  }
  if (wrongTenant) return summarize(checks);

  if (phases.azure && !options.whatIf) {
    await attempt('entra', 'Microsoft Entra', async () => {
      const principal = account.user?.type === 'servicePrincipal'
        ? await graph(['ad', 'sp', 'show', '--id', account.user.name, '--query', 'id', '-o', 'tsv'])
        : await graph(['ad', 'signed-in-user', 'show', '--query', 'id', '-o', 'tsv']);
      if (principal.status !== 0) return check('entra', 'Microsoft Entra', 'fail', 'cannot read your directory identity', 'Sign in again: az login');
      return check('entra', 'Microsoft Entra', 'ok', 'your directory identity can be read (it receives the Azure AI User role on the Foundry account)');
    });
  }

  // The reader of the Capacity Events accelerator is the only app registration this deployment can create, and only when the accelerator is named. Reading app registrations does not
  // prove the right to create one, so the policy of the tenant is read too, when Microsoft Graph lets this account: a creation cannot be tried without making the app registration.
  if (phases.rayfin && options.capacityEventsUri) {
    await attempt('entra-apps', 'Entra app registrations', async () => {
      const apps = await graph(['ad', 'app', 'list', '--filter', `displayName eq 'cuplanner-preflight-probe'`, '--query', '[0].appId', '-o', 'tsv']);
      if (apps.status !== 0) {
        return check('entra-apps', 'Entra app registrations', 'fail', 'cannot read app registrations from Microsoft Graph', 'Sign in again (az login), and ask a tenant administrator for the Application Developer role if your tenant blocks app registration; or leave --capacity-events-uri out.');
      }
      const policy = run('az', ['rest', '--method', 'get', '--url', 'https://graph.microsoft.com/v1.0/policies/authorizationPolicy', '--query', 'defaultUserRolePermissions.allowedToCreateApps', '-o', 'tsv']);
      const mayRegister = policy.status === 0 ? String(policy.stdout ?? '').trim().toLowerCase() : '';
      if (mayRegister === 'true') return check('entra-apps', 'Entra app registrations', 'ok', 'can read app registrations, and the tenant lets users register applications (the deployment creates one for the reader of the Capacity Events accelerator)');
      if (mayRegister === 'false') {
        return check('entra-apps', 'Entra app registrations', 'warn', 'can read app registrations, but the tenant does not let every user register applications: this account needs an Entra role that can (Application Developer, Application Administrator or Cloud Application Administrator), which this does not look at',
          'Ask a tenant administrator for the Application Developer role (Microsoft Entra, Roles and administrators), or to turn on "Users can register applications" (Microsoft Entra, User settings); or leave --capacity-events-uri out.');
      }
      return check('entra-apps', 'Entra app registrations', 'warn', 'can read app registrations; whether this account may create one could not be told (the policy of the tenant is not readable with this sign-in): step 2 finds out when it creates the app registration, and stops there if the account may not',
        'It needs "Users can register applications" to be on (Microsoft Entra, User settings) or the Application Developer role, which a tenant administrator gives; or leave --capacity-events-uri out.');
    });
    // The KQL database is asked with a token for its own service, which some sign-ins cannot give (the one of Azure Cloud Shell: "not a supported MSI token audience"). The deployment would
    // find out at its last step, after the Foundry project, the workspace, the app and the app registration were made: it is found here, before anything is created.
    await attempt('kusto-token', 'KQL database sign-in', async () => {
      try {
        (deps.token ?? azureToken)(KUSTO_RESOURCE);
      } catch (error) {
        const lines = String(error?.message ?? error).replace(/\r/g, '').split('\n').map((line) => line.trim()).filter(Boolean);
        const reason = lines.find((line) => /^ERROR/i.test(line)) ?? lines[0] ?? 'no reason given';
        return check('kusto-token', 'KQL database sign-in', 'fail', `the Azure CLI cannot give this sign-in a token for the KQL database of the accelerator (${reason.slice(0, 200)})`,
          'Azure Cloud Shell signs the Azure CLI in with a token service that issues tokens for some services only, and the KQL databases are not among them. Either leave --capacity-events-uri out (the app then reads FUAM only, and what its test queries cost cannot be read back), run the deployment from another terminal, or, in Cloud Shell, sign the Azure CLI in again as the Azure message says (az logout, then az login --scope "https://kusto.kusto.windows.net/.default"; not tried here) and run this check again.');
      }
      return check('kusto-token', 'KQL database sign-in', 'ok', 'the Azure CLI gives this sign-in a token for the KQL database of the accelerator');
    });
  }

  if (phases.azure) {
    // What the account may do in Azure is read before anything is created: every missing right is named at once (the deployment itself would stop at the first one). The roles
    // given on the resource group count when it already exists.
    await attempt('azure-rights', 'Azure rights', async () => {
      const subscription = options.subscription ?? account.id;
      const group = options.resourceGroup ?? deps.state?.azure?.resourceGroupName ?? `rg-${options.environment}-foundry`;
      // The roles given on the group count unless it is known not to exist: a lookup that failed leaves them in play (a failed read of them is then a warning, not a failure).
      let known;
      try { known = lookUpResourceGroup(run, group, subscription); } catch (error) { known = { error: error instanceof Error ? error.message : String(error) }; }
      return azureRightsCheck({ request: deps.arm ?? arm, subscription, group: known.exists === false ? undefined : group, whatIf: options.whatIf === true });
    });
    const recorded = options.environment ? deps.state?.azure : undefined;
    // A model that is not validated, or that retires soon, is said first: it is the reason for a choice, not an obstacle, so it is a warning.
    checks.push(...modelNotes(options.model ?? DEFAULT_MODEL, deps.now ?? Date.now()));
    // An environment that already holds the deployment this run would use has its quota counted in the usage; one that would get another model is a new deployment.
    if (recorded && !movesToAnotherDeployment({ model: options.model ?? DEFAULT_MODEL, modelDeployment: options.modelDeployment }, deps.state)) {
      checks.push(check('quota', 'Model quota', 'ok', 'this environment is already deployed; its model deployment is part of the current usage'));
    } else {
      await attempt('quota', 'Model quota', async () => {
        const location = options.location ?? 'swedencentral';
        const usageOf = (region) => json('az', ['cognitiveservices', 'usage', 'list', '--location', region, ...(options.subscription ? ['--subscription', options.subscription] : [])]);
        const usages = usageOf(location);
        const model = options.model ?? DEFAULT_MODEL;
        // Without the local record (a new notebook session, another machine) the deployment may still be in Azure: its capacity is part of the usage, and a rerun keeps it.
        const held = options.environment ? lookUpModelDeployment(run, {
          subscription: options.subscription, resourceGroup: options.resourceGroup ?? deps.state?.azure?.resourceGroupName ?? `rg-${options.environment}-foundry`,
          foundryName: options.foundryName, deployment: deploymentNameFor({ model, modelDeployment: options.modelDeployment }), model,
        }) : undefined;
        const asked = { model, capacity: options.modelCapacity ?? String(DEFAULT_CAPACITY), location, adjustable: options.modelCapacityAuto === true, existing: held?.capacity ?? 0 };
        const result = quotaCheck(usages, asked);
        if (result.status !== 'fail') return result;
        // Not enough: what else could be done is looked at from the same listing (the other models of the list), and in a few other regions, so that the advice names a region only
        // when one has quota, and says so when none does.
        progress('  the quota falls short: looking at the other models and at a few other regions ...');
        const others = {
          models: modelsWithQuota(usages, { except: model }),
          regions: regionsWithQuota({ model, location, usageOf: (region) => { progress(`  looking at the quota in ${region} ...`); try { return usageOf(region); } catch { return undefined; } } }),
        };
        return quotaCheck(usages, { ...asked, others });
      });
    }
  }

  if (phases.azure && options.subscription) {
    // Only for names that were chosen: the default names are made from the environment, so they are this deployment's own.
    if (options.resourceGroup) {
      await attempt('group', 'Resource group', async () => {
        const group = lookUpResourceGroup(run, options.resourceGroup, options.subscription);
        if (group.error) {
          return check('group', 'Resource group', 'fail', `could not look for ${options.resourceGroup} (${group.error})`,
            'The deployment only uses a group it can show to be its own, so a group it cannot read stops it. Check that you can read resource groups in this subscription, then run again.');
        }
        if (!group.exists) return check('group', 'Resource group', 'ok', `${options.resourceGroup} does not exist yet and will be created`);
        // The deployment tags the group it uses, and teardown deletes a group that carries these tags, with everything in it.
        return ownsResourceGroup(group.tags, options.environment)
          ? check('group', 'Resource group', 'ok', `${options.resourceGroup} is this environment's own and will be updated`)
          : check('group', 'Resource group', 'fail', `${options.resourceGroup} already exists and is not this deployment's (it is not tagged workload=${RESOURCE_WORKLOAD}, environment=${options.environment})`,
            'Choose another --resource-group: the deployment tags the group it uses, and teardown deletes that whole group with everything in it.');
      });
    }
    if (options.foundryName) {
      await attempt('foundry-name', 'Foundry name', async () => {
        if (deps.state?.azure?.accountName === options.foundryName) return check('foundry-name', 'Foundry name', 'ok', `${options.foundryName} is this environment's own account`);
        let answered;
        try {
          answered = await (deps.arm ?? arm)('POST', `https://management.azure.com/subscriptions/${options.subscription}/providers/Microsoft.CognitiveServices/checkDomainAvailability?api-version=2023-05-01`,
            { subdomainName: options.foundryName, type: 'Microsoft.CognitiveServices/accounts' });
        } catch {
          answered = undefined;
        }
        if (answered?.status !== 200) return check('foundry-name', 'Foundry name', 'warn', `could not ask Azure whether ${options.foundryName} is free`, 'Azure refuses a name that is taken when it creates the account.');
        const answer = answered.json ?? {};
        if (answer.isSubdomainAvailable === true) return check('foundry-name', 'Foundry name', 'ok', `${options.foundryName} is free`);
        // Taken, but perhaps by this deployment's own account: a rerun, a run from another machine, or one whose state was not saved. It is then in the group the deployment uses.
        const groupName = options.resourceGroup ?? deps.state?.azure?.resourceGroupName ?? `rg-${options.environment}-foundry`;
        const account = run('az', ['cognitiveservices', 'account', 'show', '--name', options.foundryName, '--resource-group', groupName, '--subscription', options.subscription, '-o', 'json']);
        if (account.status === 0 && ownsResourceGroup(lookUpResourceGroup(run, groupName, options.subscription).tags, options.environment)) {
          return check('foundry-name', 'Foundry name', 'ok', `${options.foundryName} is this environment's own account, in ${groupName}`);
        }
        return check('foundry-name', 'Foundry name', 'fail', `${options.foundryName} cannot be used: ${answer.reason ?? 'Azure says it is not available'}`,
          'Choose another --foundry-name. It is the first part of the Foundry endpoint address, so it must be unique across Azure.');
      });
    }
  }

  if (phases.agents) {
    await attempt('azd', 'Azure Developer CLI', async () => {
      const azd = options.azdPath ?? 'azd';
      const result = run(azd, ['version']);
      if (result.status !== 0 || result.error) {
        return check('azd', 'Azure Developer CLI', 'fail', `${azd} was not found`, 'Install azd 1.37 or newer: winget install microsoft.azd (Windows), brew install azd (macOS), curl -fsSL https://aka.ms/install-azd.sh | bash (Linux).');
      }
      const version = parseVersion(result.stdout);
      return atLeast(version, MIN_AZD)
        ? check('azd', 'Azure Developer CLI', 'ok', `${version.join('.')}${options.azdPath ? ` (${options.azdPath})` : ''}`)
        : check('azd', 'Azure Developer CLI', 'fail', `${version?.join('.') ?? 'unknown version'} found, ${MIN_AZD.join('.')} or newer required`,
          'Upgrade it (winget upgrade microsoft.azd / brew upgrade azd / the install script), or download a release from https://github.com/Azure/azure-dev/releases and pass --azd-path <azd executable>.');
    });
  }

  if (phases.rayfin) {
    await attempt('fabric', 'Fabric access', async () => {
      try {
        (deps.token ?? azureToken)('https://api.fabric.microsoft.com');
      } catch {
        return check('fabric', 'Fabric access', 'fail', 'no Fabric token can be issued for this sign-in', `Sign in with the account that uses Fabric: az login --tenant ${account.tenantId}`);
      }
      if (options.workspaceId) {
        if (!GUID.test(options.workspaceId)) return check('fabric', 'Fabric workspace', 'fail', `${options.workspaceId} is not a workspace id`, 'Use the GUID after /groups/ in the workspace URL.');
        const workspace = await request('GET', `/workspaces/${options.workspaceId}`);
        if (workspace.status !== 200) return check('fabric', 'Fabric workspace', 'fail', `workspace ${options.workspaceId} is not available to you (HTTP ${workspace.status})`, 'Check the id, and that you have a role in the workspace that can create items (Contributor, Member or Admin): an Admin of the workspace adds you under Manage access.');
        if (!workspace.json.capacityId) return check('fabric', 'Fabric workspace', 'fail', `"${workspace.json.displayName}" has no capacity`, 'Assign an F2+ or trial capacity to it in the workspace settings, or use --capacity-id to create a new workspace.');
        const capacity = (await listCapacities(request).catch(() => [])).find((candidate) => candidate.id === workspace.json.capacityId);
        if (capacity && capacity.state !== 'Active') return check('fabric', 'Fabric workspace', 'fail', `"${workspace.json.displayName}" runs on ${capacity.displayName}, which is ${capacity.state}`, 'Resume the capacity in the Azure portal, then run again.');
        return check('fabric', 'Fabric workspace', 'ok', `"${workspace.json.displayName}"${capacity ? ` on ${capacity.displayName} (${capacity.sku})` : ''}`);
      }
      const capacities = await listCapacities(request);
      if (options.capacityName) {
        const found = findCapacityByName(capacities, options.capacityName);
        return found.capacity
          ? check('fabric', 'Fabric capacity', 'ok', describeCapacity(found.capacity))
          : check('fabric', 'Fabric capacity', 'fail', found.reason, 'Pass --capacity-name with the name of one of the capacities you can use (node scripts/preflight.mjs lists them), or --capacity-id <id>, or --workspace-id <id>.');
      }
      if (options.capacityId) {
        const chosen = capacities.find((capacity) => capacity.id.toLowerCase() === options.capacityId.toLowerCase());
        if (!chosen) return check('fabric', 'Fabric capacity', 'fail', `capacity ${options.capacityId} is not in the list of capacities you can use`, 'List yours with: node scripts/preflight.mjs, or in the Fabric admin portal (Capacity settings). You must be a capacity contributor: a capacity administrator adds you (Fabric admin portal, Capacity settings, the capacity, Contributor permissions).');
        if (chosen.state !== 'Active') return check('fabric', 'Fabric capacity', 'fail', `${chosen.displayName} is ${chosen.state}`, 'Resume it in the Azure portal, then run again.');
        if (!ELIGIBLE_SKU.test(String(chosen.sku))) return check('fabric', 'Fabric capacity', 'fail', `${chosen.displayName} is ${chosen.sku}, which cannot host Fabric items`, 'Use an F2+, trial or P1+ capacity.');
        return check('fabric', 'Fabric capacity', 'ok', `${chosen.displayName} (${chosen.sku}, ${chosen.region})`);
      }
      const picked = pickCapacity(capacities);
      return picked.capacity
        ? check('fabric', 'Fabric capacity', 'ok', `${picked.capacity.displayName} (${picked.capacity.sku}, ${picked.capacity.region}) is the only active one and will be used`)
        : check('fabric', 'Fabric capacity', 'fail', picked.reason, 'Pass --capacity-name <name>, --capacity-id <id> or --workspace-id <id> (in a terminal, deploy.mjs and deploy-rayfin.mjs ask which capacity instead).');
    });

    // The tenant settings that the deployment and the app depend on: read when this account is a Fabric administrator, else said to be tested by use (the lines of this check
    // that follow, and the run itself).
    await attempt('tenant-settings', 'Tenant settings', () => tenantSettingsCheck({
      request,
      servicePrincipal: account.user?.type === 'servicePrincipal',
      creatingWorkspace: !options.workspaceId,
      skipFuam: options.skipFuam === true,
      workspaceExists: () => workspaceNamed(request, options.workspaceName),
    }));

    await attempt('rayfin', 'Rayfin CLI', async () => {
      const installed = (deps.exists ?? fs.existsSync)(path.join(root, 'node_modules', '@microsoft', 'rayfin-cli', 'package.json'));
      // --rayfin-login is the Rayfin CLI's own sign-in, which keeps it with keytar, a native module: said here, before step 1 creates anything, rather than after it.
      if (options.rayfinLogin) {
        if (!installed) return check('rayfin', 'Rayfin CLI', 'ok', 'will be installed by the deployment with the install scripts of its packages, because --rayfin-login needs keytar (github.com, or Python and a C++ compiler)');
        const problem = (deps.keytarProblem ?? keytarProblemIn)(root);
        return problem
          ? check('rayfin', 'Rayfin CLI', 'fail', `installed, but keytar does not load, and --rayfin-login needs it (${problem})`, KEYTAR_PROBLEM)
          : check('rayfin', 'Rayfin CLI', 'ok', 'installed, and keytar loads');
      }
      return installed
        ? check('rayfin', 'Rayfin CLI', 'ok', 'installed')
        : check('rayfin', 'Rayfin CLI', 'ok', 'will be installed by the deployment (npm ci --ignore-scripts, a couple of minutes)');
    });

    // FUAM is the default source of the planner and is not deployed from here. It is checked where the options say it is: it is never looked for without being named, but a run that
    // did not name it is told where this account can read it.
    let fuamModel;
    if (options.skipFuam) {
      checks.push(check('fuam', 'FUAM', 'warn', 'skipped (--skip-fuam): the app will not read FUAM', 'Without it the app reads the Capacity Metrics model (when you connect it) or takes the numbers by hand.'));
    } else {
      await attempt('fuam', 'FUAM', async () => {
        const fix = `Give the workspace of FUAM with --fuam-workspace <name or id> (and its core model with --fuam-model when it is not called ${FUAM_MODEL_NAME}), deploy FUAM first (${FUAM_URL}), or use --skip-fuam.`;
        if (!String(options.fuamWorkspace ?? '').trim()) {
          const where = await searchSemanticModels(FUAM_MODEL_NAME, request).catch(() => undefined);
          return check('fuam', 'FUAM', 'fail', 'the workspace of FUAM is not given: the deployment does not look for FUAM by itself', `${fuamHint(where)} ${fix}`);
        }
        const found = await findFuam(options, request);
        fuamModel = found.model;
        return found.model
          ? check('fuam', 'FUAM', 'ok', `${found.model.modelName} in "${found.model.workspaceName}" will be connected`)
          : check('fuam', 'FUAM', 'fail', found.reason.split('\n')[0], `Check --fuam-workspace and --fuam-model, and that this account can read the model: an Admin of the workspace gives the Viewer role (Manage access), the owner of the model its Read and Build permissions (Manage permissions). ${fix}`);
      });
    }

    // The models the app may read: every id of a list is looked up as the app's functions will (name, workspace, capacity), and --allow-all-models is said for what it is. Run on its
    // own, without a deployment in mind, the preflight is only told that a deployment will need the choice.
    const listed = options.allowedModels !== undefined ? parseAllowedModels(options.allowedModels) : undefined;
    if (options.allowAllModels) {
      checks.push(check('allowed-models', 'Allowed models', 'warn', describeAllowList(options), ALLOW_ALL_WARNING.replace(/^WARNING: /, '')));
    } else if (listed?.ids.length && !listed.bad.length) {
      progress('  checking the allowed models ...');
      try {
        const resolveItems = deps.resolveItems ?? ((ids) => resolveFabricItems(ids, { token: (deps.token ?? azureToken)('https://api.fabric.microsoft.com'), request: deps.fetch ?? fetch }));
        checks.push(...await checkAllowedModels(listed.ids, { resolveItems, request, capacities: () => listCapacities(request), progress }));
      } catch (error) {
        checks.push(check('allowed-models', 'Allowed models', 'warn', `the models could not be looked up (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`, 'Run the check again.'));
      }
    } else if (options.allowedModels === undefined) {
      checks.push(check('allowed-models', 'Allowed models', 'warn', 'not given: a deployment of the app needs --allowed-models <ids> or --allow-all-models', ALLOW_LIST_NOT_GIVEN.replace(/\n\s+/g, ' ')));
    }

    // The capacities the app will serve: those of the models it may read.
    const served = checks.filter((entry) => entry.id.startsWith('allowed-model-') && entry.capacity).map((entry) => entry.capacity);
    // The accelerator only receives the operation events of the capacities in its own region: said when it is connected, for the capacities whose region is known.
    const events = options.capacityEventsUri ? acceleratorRegionCheck(served) : undefined;
    if (events) checks.push(check('capacity-events-region', 'Accelerator region', events.status, events.detail, events.fix));

    // How recent FUAM's data is for the capacities the app will serve (those of the models it may read, or any capacity when it may read every model), as this account reads it. An old or an
    // unreadable reading is a warning with what to do, never a failure: the deployment does not need the data, the app's users do.
    if (fuamModel) {
      const execute = deps.executeQuery ?? (async (call) => {
        let token;
        try { token = (deps.powerBiToken ?? (() => (deps.token ?? azureToken)(POWER_BI_RESOURCE)))(); } catch { throw Object.assign(new Error('no token'), { code: 'NO_TOKEN' }); }
        return executeQuery({ ...call, token, request: deps.fetch ?? fetch });
      });
      try {
        checks.push(...await checkFuamFreshness({ fuam: fuamModel, capacities: served, execute, request, now: deps.now ?? Date.now(), pause, progress }));
      } catch (error) {
        checks.push(check('fuam-data-1', 'FUAM data', 'warn', `could not be read (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`, 'Run the check again. The deployment does not need this: it tells you how recent the data the app will show is.'));
      }
    }
  }

  return summarize(checks);
}

function summarize(checks) {
  return { checks, ok: checks.every((entry) => entry.status !== 'fail') };
}

const MARKS = { ok: '[ ok ]', warn: '[warn]', fail: '[FAIL]' };
export function formatChecks(checks, { skipFuam = false } = {}) {
  const width = Math.max(...checks.map((entry) => entry.label.length));
  // A detail of several lines (one right that is missing on each) keeps its lines under the first.
  const indent = ' '.repeat(2 + MARKS.ok.length + 1 + width + 2);
  const lines = checks.map((entry) => {
    const head = `  ${MARKS[entry.status]} ${entry.label.padEnd(width)}  ${String(entry.detail).replace(/\n/g, `\n${indent}`)}`;
    return entry.fix && entry.status !== 'ok' ? `${head}\n         -> ${entry.fix.replace(/\n/g, '\n            ')}` : head;
  });
  const failed = checks.filter((entry) => entry.status === 'fail').length;
  const warned = checks.filter((entry) => entry.status === 'warn').length;
  lines.push(failed ? `\n${failed} problem${failed > 1 ? 's' : ''} to fix before deploying.` : `\nReady to deploy${warned ? ` (${warned} warning${warned > 1 ? 's' : ''})` : ''}.`);
  const readers = skipFuam ? 'each person who uses the app needs read access to the models they plan' : 'each person who uses the app needs read access to FUAM\'s core semantic model (Read and Build, the permissions the Rayfin connector\'s queries need, and a valid data-source credential) and to the models they plan';
  lines.push(`Not checked from here: ${readers}, and the account that owns the app needs the Fabric permission to list capacities (Capacity.Read.All).`);
  return lines.join('\n');
}

async function main() {
  const { parseArgs } = await import('./deploy.mjs');
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node scripts/preflight.mjs --subscription <id> [--fuam-workspace <name|id> | --skip-fuam] [--allowed-models <ids> | --allow-all-models] [--capacity-name <name> | --capacity-id <guid> | --workspace-id <guid>] [--location <region>] [--model <name>] [--model-capacity <n>] [--azd-path <path>]\nSame options as scripts/deploy.mjs; nothing is created. Without --fuam-workspace it says where this account can read FUAM_Core_SM. With --allowed-models it looks up each model (name, workspace, capacity).');
    return;
  }
  const problems = [...shapeProblems(options), ...capacityEventsProblems(options), ...allowListProblems(options, { required: false })];
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
    return;
  }
  const result = await runPreflight(options, { progress: log });
  log(formatChecks(result.checks, { skipFuam: options.skipFuam }));
  process.exitCode = result.ok ? 0 : 1;
}

if (isMain(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'Preflight failed.'); process.exitCode = 1; });
}
