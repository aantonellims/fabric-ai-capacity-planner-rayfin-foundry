#!/usr/bin/env node
// End-to-end deployment of the AI Capacity Planner: a Fabric app (built with Rayfin) and its advisor agent (Microsoft Foundry), in two steps that can be run on their own or together:
//
//   Step 1, scripts/provision.mjs: everything outside Fabric
//     0. Preflight: tools, sign-ins, quota and FUAM are checked before anything is created (scripts/preflight.mjs)
//     1. Azure: resource group, Microsoft Foundry account + project + model deployment, and the Azure AI User role of the person who deploys (infra/main.bicep)
//     2. Foundry: the three versioned Skills and the agent cu-planner-advisor on the Microsoft Copilot harness (scripts/deploy-agents.mjs)
//   Step 2, scripts/deploy-rayfin.mjs: the Fabric app, created and deployed with the Rayfin CLI
//     3. Fabric: workspace on your capacity; FUAM, the default source of the planner, looked up where you say it is (--fuam-workspace, or --skip-fuam) and written into rayfin/rayfin.yml as the connector it reads
//     4. Rayfin: `rayfin up` creates and deploys the app (web site, functions, connectors)
//     5. Rayfin secrets: the Foundry project and agent the functions call, the semantic models the app may read (--allowed-models, or * with --allow-all-models: always set) and, when you name the Capacity Events accelerator, its read-only reader (a service principal)
//     6. A check of the deployed app (scripts/smoke.mjs)
//   scripts/deploy.mjs (this file, run directly) does both steps in order.
//
// This file holds the implementation of both; provision.mjs and deploy-rayfin.mjs only call runDeployment with their phase.
// Every step is idempotent: run it again to update.
import fs from 'node:fs';
import path from 'node:path';
import { activeTenant, az, azJson, azTsv, azureToken, ensureTenant, exec, explainFailure, fabric, GUID, isMain, loadState, log, recordedEnvironments, root, saveState, step } from './lib/cli.mjs';
import { projectFolderProblem, shapeProblems } from './lib/validate.mjs';
import { ALLOW_ALL_WARNING, allowListProblems, allowListRecord, allowListValue, applyRecordedAllowList, describeAllowList } from './lib/allowlist.mjs';
import { buildEnvironment, buildInfoLine, readBuildInfo } from './lib/build-info.mjs';
import { DEFAULT_CAPACITY, DEFAULT_MODEL, MIN_CAPACITY, deploymentNameFor, isListedModel, modelList, movesToAnotherDeployment, unlistedModelProblem, versionOf } from './lib/model.mjs';
import { askChoice, canAsk } from './lib/prompt.mjs';
import { appDir, appConnection, desiredConnectors, planConnectors, rayfinCli, rayfinConfigFile, rayfinEnv, receiptItemId, withoutHostingUrls } from './lib/rayfin.mjs';
import { FUAM_MODEL_NAME, FUAM_NOT_GIVEN, describeSemanticModel, findFuam, findRefreshPipeline, frontendEnvText } from './lib/fuam.mjs';
import { CAPACITY_EVENTS_SECRETS, DEFAULT_DATABASE, capacityEventsProblems, connectCapacityEvents, ensureReaderApp } from './lib/capacity-events.mjs';
import { describeCapacity, eligibleCapacities, findCapacityByName, formatChecks, listCapacities, ownsResourceGroup, pickCapacity, runPreflight } from './preflight.mjs';

export const DEFAULT_ITEM_NAME = 'ai-capacity-planner';
export const DEFAULT_ENVIRONMENT = 'cuplanner';
export const DEFAULT_WORKSPACE_NAME = 'AI Capacity Planner';
export const FRONTEND_ENV_FILE = path.join(appDir, 'packages', 'frontend', '.env.production.local');
// The agent the app calls: its name is in agent/agent.json, written by agent/scripts/build-azure-yaml.mjs.
export const agentName = () => JSON.parse(fs.readFileSync(path.join(root, 'agent', 'agent.json'), 'utf8')).name;
// The address of a Foundry project, as the function accepts it (packages/functions/src/agent-config.ts).
export const PROJECT_ENDPOINT = /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.services\.ai\.azure\.com\/api\/projects\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/?$/i;

// "all" is deploy.mjs, "provision" is step 1 (provision.mjs), "rayfin" is step 2 (deploy-rayfin.mjs).
export const PHASES = {
  all: { script: 'deploy.mjs' },
  provision: { script: 'provision.mjs' },
  rayfin: { script: 'deploy-rayfin.mjs' },
};

// Options that belong to one step only. Each step refuses the other's and says which script takes it; deploy.mjs accepts both.
export const STEP_ONE_OPTIONS = ['location', 'model', 'model-version', 'model-capacity', 'model-deployment', 'resource-group', 'foundry-name', 'foundry-project', 'azd-path', 'skip-azure', 'skip-agents', 'what-if'];
export const STEP_TWO_OPTIONS = ['capacity-id', 'capacity-name', 'workspace-id', 'workspace-name', 'item-name', 'fuam-workspace', 'fuam-model', 'skip-fuam', 'capacity-metrics-workspace-id', 'capacity-metrics-model-id',
  'allowed-models', 'allow-all-models', 'capacity-events-uri', 'capacity-events-database', 'service-principal', 'foundry-endpoint', 'skip-smoke', 'rayfin-login'];

const OPTION_HELP = {
  subscription: ['--subscription <id>', 'Azure subscription that will host the Foundry resources.'],
  'subscription-step-two': ['--subscription <id>', 'Azure subscription of step 1. It is read from the recorded state; give it only to have it checked.'],
  'capacity-id': ['--capacity-id <guid>', 'Fabric capacity (F2+/trial), by id, on which a new workspace is created.'],
  'capacity-name': ['--capacity-name <name>', 'Fabric capacity, by its name (any letter case), instead of --capacity-id.'],
  'workspace-id': ['--workspace-id <guid>', 'Deploy into an existing Fabric workspace instead of creating one.'],
  'workspace-name': ['--workspace-name <name>', `Name of the workspace to create/reuse (default "${DEFAULT_WORKSPACE_NAME}").`],
  'item-name': ['--item-name <name>', `Name of the Rayfin app item in the workspace (default "${DEFAULT_ITEM_NAME}", or the one recorded for the environment).`],
  'fuam-workspace': ['--fuam-workspace <name|id>', 'The workspace that holds FUAM\'s core semantic model, by its name (any letter case) or its id. Needed unless --skip-fuam: the deployment does not look for FUAM by itself.\nnode scripts/preflight.mjs shows where this account can read FUAM_Core_SM.'],
  'fuam-model': ['--fuam-model <name|id>', `FUAM's core semantic model in that workspace, by its name or its id (default "${FUAM_MODEL_NAME}"). Needs --fuam-workspace.`],
  'skip-fuam': ['--skip-fuam', 'Deploy without the FUAM connector, instead of --fuam-workspace. The planner then reads the Capacity Metrics model (when you connect it) or takes the numbers by hand.'],
  'capacity-metrics-workspace-id': ['--capacity-metrics-workspace-id <guid>', 'Optional, and not supported by Microsoft: the workspace of the Fabric Capacity Metrics model, to let the planner read it. Needs --capacity-metrics-model-id.'],
  'capacity-metrics-model-id': ['--capacity-metrics-model-id <guid>', 'The id of the Capacity Metrics semantic model. Needs --capacity-metrics-workspace-id.'],
  'allowed-models': ['--allowed-models <ids>', 'Comma-separated semantic model ids: the only models the app may read (the ALLOWED_MODEL_IDS secret). Needed unless --allow-all-models. A model\'s id is the GUID after /semanticmodels/\n(or /datasets/) in the address the Fabric portal shows when you open it.'],
  'allow-all-models': ['--allow-all-models', 'Needed unless --allowed-models. The app may read every semantic model the person who deploys can read (the secret is set to *). Its functions run as that person, so every\nuser of the app can then run model inspection, value look-ups and test queries on all of those models.'],
  'capacity-events-uri': ['--capacity-events-uri <url>', 'Optional: the query address of the "Capacity Utilization" KQL database of the Capacity Events accelerator. It lets the planner read the cost of its test queries.\nThe deployment makes a service principal that may only read that database and sets the five CAPACITY_EVENTS secrets. You must be an administrator of the database.'],
  'capacity-events-database': ['--capacity-events-database <name>', `The KQL database of the accelerator (default "${DEFAULT_DATABASE}"). Needs --capacity-events-uri.`],
  'service-principal': ['--service-principal <name>', 'Entra app registration name of the Capacity Events reader (default "sp-<environment>-capevents", or the one recorded).'],
  'foundry-endpoint': ['--foundry-endpoint <url>', 'Use this Microsoft Foundry project (https://<account>.services.ai.azure.com/api/projects/<project>) instead of the one step 1 recorded. The agent must already be\ndeployed there (agent/README.md), and the person who deploys needs the Azure AI User role on it. Step 1 is then not needed.'],
  environment: ['--environment <name>', `Resource name prefix, 3-20 lowercase letters/digits (default "${DEFAULT_ENVIRONMENT}"). One environment per Fabric workspace.`],
  location: ['--location <region>', 'Azure region (default "swedencentral").'],
  model: ['--model <name>', `The model to deploy: ${modelList()} (default "${DEFAULT_MODEL}"). A model outside this list is refused: the Advisor was only evaluated on the validated one.\n--model-capacity sets the quota of the deployment in thousand tokens per minute (default ${DEFAULT_CAPACITY}, or what is free when that is less, ${MIN_CAPACITY} at least).`],
  'model-version': ['--model-version <version>', 'The version of the model to deploy. Without it the version this project deploys for the model (see --model). Set it only to deploy another version of a listed model.'],
  'model-deployment': ['--model-deployment <name>', 'Name of the model deployment the agent uses (default: the name of the model, for example "gpt-6.1-terra").'],
  'resource-group': ['--resource-group <name>', 'Azure resource group to create (default "rg-<environment>-foundry"). Teardown deletes all of it, so it must be one only this deployment uses.'],
  'foundry-name': ['--foundry-name <name>', 'Microsoft Foundry account (default "aif-<environment>-<suffix>"). It starts the endpoint address, so it must be unique across Azure.'],
  'foundry-project': ['--foundry-project <name>', 'Microsoft Foundry project (default "<environment>-project").'],
  'azd-path': ['--azd-path <path>', 'azd executable (1.37+), if the one on PATH is older.'],
  'skip-azure': ['--skip-azure', 'Skip the Azure resources.'],
  'skip-agents': ['--skip-agents', 'Skip the Foundry Skills and agent.'],
  'skip-rayfin': ['--skip-rayfin', 'Skip step 2: the Fabric app and what follows it.'],
  'skip-smoke': ['--skip-smoke', 'Do not check the deployed app at the end (node scripts/smoke.mjs runs on its own, too).'],
  'rayfin-login': ['--rayfin-login', 'Use your own "rayfin login" session instead of authenticating the Rayfin CLI with your Azure CLI sign-in.'],
  'skip-preflight': ['--skip-preflight', 'Do not run the prerequisite checks first (npm run preflight runs them on their own).'],
  'what-if': ['--what-if', 'Preview the Azure deployment only.'],
};

const HELP_LAYOUT = {
  all: {
    usage: 'Usage: node scripts/deploy.mjs --subscription <id> (--fuam-workspace <name|id> | --skip-fuam) (--allowed-models <ids> | --allow-all-models) [--capacity-name <name> | --capacity-id <guid> | --workspace-id <guid>] [options]\n       npm run deploy -- --subscription <id> --fuam-workspace <name|id> --allowed-models <ids> [options]',
    about: 'Both steps in order: step 1 (scripts/provision.mjs: Azure and Microsoft Foundry), then step 2 (scripts/deploy-rayfin.mjs: the Fabric app, created and deployed with\nthe Rayfin CLI). Each step can also be run on its own.',
    sections: [
      ['Required', ['subscription']],
      ['FUAM, what the planner reads (give its workspace, or deploy without it)', ['fuam-workspace', 'fuam-model', 'skip-fuam']],
      ['Which models the app may read (give exactly one)', ['allowed-models', 'allow-all-models']],
      ['Fabric target (one of; with none, the only active Fabric capacity you can use is picked, and with several a terminal asks which)', ['capacity-id', 'capacity-name', 'workspace-id']],
      ['Options', ['workspace-name', 'item-name', 'capacity-metrics-workspace-id', 'capacity-metrics-model-id', 'capacity-events-uri', 'capacity-events-database',
        'service-principal', 'environment', 'location', 'model', 'model-version', 'model-deployment', 'resource-group', 'foundry-name', 'foundry-project', 'azd-path', 'skip-azure', 'skip-agents', 'skip-rayfin', 'skip-smoke', 'rayfin-login', 'skip-preflight', 'what-if']],
    ],
  },
  provision: {
    usage: 'Usage: node scripts/provision.mjs --subscription <id> [options]\n       npm run provision -- --subscription <id> [options]',
    about: 'Step 1 of 2. Provisions everything outside Fabric: the Azure resource group with the Microsoft Foundry account, project and model deployment, and the Foundry Skills and\nthe advisor agent on the Microsoft Copilot harness. It records what step 2 needs in infra/.deployment/<environment>/state.json.\nStep 2 (scripts/deploy-rayfin.mjs) then creates and deploys the Fabric app.',
    sections: [
      ['Required', ['subscription']],
      ['Options', ['environment', 'location', 'model', 'model-version', 'model-deployment', 'resource-group', 'foundry-name', 'foundry-project', 'azd-path', 'skip-azure', 'skip-agents', 'skip-preflight', 'what-if']],
    ],
  },
  rayfin: {
    usage: 'Usage: node scripts/deploy-rayfin.mjs (--fuam-workspace <name|id> | --skip-fuam) (--allowed-models <ids> | --allow-all-models) [--environment <name>] [--capacity-name <name> | --capacity-id <guid> | --workspace-id <guid>] [options]\n       npm run deploy:rayfin -- --fuam-workspace <name|id> --allowed-models <ids> [options]',
    about: 'Step 2 of 2. Creates and deploys the Fabric app with the Rayfin CLI (rayfin up): workspace, protected web site, functions and the connector to FUAM. Then it sets the Rayfin\nsecrets (the Foundry project and agent the functions call, the models the app may read, and the Capacity Events reader when you name the accelerator) from what step 1 (scripts/provision.mjs) recorded in\ninfra/.deployment/<environment>/state.json, so use the same --environment as in step 1. A rerun that gives neither --allowed-models nor --allow-all-models keeps the choice recorded for the environment.',
    sections: [
      ['FUAM, what the planner reads (give its workspace, or deploy without it)', ['fuam-workspace', 'fuam-model', 'skip-fuam']],
      ['Which models the app may read (give exactly one; a rerun keeps the recorded choice)', ['allowed-models', 'allow-all-models']],
      ['Fabric target (one of; with none, the workspace recorded for the environment, or else the only active capacity you can use, and with several a terminal asks which)', ['capacity-id', 'capacity-name', 'workspace-id']],
      ['Options', ['environment', 'subscription-step-two', 'workspace-name', 'item-name', 'capacity-metrics-workspace-id', 'capacity-metrics-model-id', 'capacity-events-uri',
        'capacity-events-database', 'service-principal', 'foundry-endpoint', 'skip-smoke', 'rayfin-login', 'skip-preflight']],
    ],
  },
};

export function helpText(phase = 'all') {
  const layout = HELP_LAYOUT[phase];
  const width = 36;
  const sections = layout.sections.map(([title, keys]) => `${title}\n${keys.map((key) => {
    const [name, text] = OPTION_HELP[key];
    const indent = (line) => `${' '.repeat(width + 2)}${line}`;
    // A name that does not fit in its column has the line to itself, and its text follows on the next lines.
    if (name.length >= width) return [`  ${name}`, ...text.split('\n').map(indent)].join('\n');
    const [first, ...more] = text.split('\n');
    return [`  ${name.padEnd(width - 1)} ${first}`, ...more.map(indent)].join('\n');
  }).join('\n')}`);
  return `${layout.usage}\n\n${layout.about}\n\n${sections.join('\n\n')}\n`;
}

// What the step does with an option that belongs to the other step.
function refuseOtherStep(key, phase) {
  const script = PHASES[phase].script;
  if (key === 'skip-rayfin' && phase !== 'all') throw new Error(`--skip-rayfin is not an option of scripts/${script}; it only exists on scripts/deploy.mjs, which runs both steps.`);
  if (phase === 'provision' && STEP_TWO_OPTIONS.includes(key)) throw new Error(`--${key} is not an option of scripts/provision.mjs (step 1): it belongs to step 2, scripts/deploy-rayfin.mjs. scripts/deploy.mjs takes both.`);
  if (phase === 'rayfin' && STEP_ONE_OPTIONS.includes(key)) throw new Error(`--${key} is not an option of scripts/deploy-rayfin.mjs (step 2): it belongs to step 1, scripts/provision.mjs. scripts/deploy.mjs takes both.`);
}

export function parseArgs(argv, phase = 'all') {
  // modelCapacityAuto: no --model-capacity was given, so the default is only what is asked for first; the prerequisite checks may lower it to the quota that is free.
  const options = { environment: DEFAULT_ENVIRONMENT, location: 'swedencentral', model: DEFAULT_MODEL, modelCapacity: String(DEFAULT_CAPACITY), modelCapacityAuto: true, workspaceName: DEFAULT_WORKSPACE_NAME };
  const flags = new Set(['skip-azure', 'skip-agents', 'skip-rayfin', 'skip-fuam', 'skip-smoke', 'skip-preflight', 'rayfin-login', 'what-if', 'allow-all-models', 'help']);
  const values = new Set(['subscription', 'capacity-id', 'capacity-name', 'workspace-id', 'workspace-name', 'item-name', 'fuam-workspace', 'fuam-model', 'capacity-metrics-workspace-id', 'capacity-metrics-model-id', 'allowed-models',
    'capacity-events-uri', 'capacity-events-database', 'service-principal', 'foundry-endpoint', 'environment', 'location', 'model', 'model-version', 'model-capacity', 'model-deployment', 'resource-group', 'foundry-name', 'foundry-project', 'azd-path']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (flags.has(key)) { refuseOtherStep(key, phase); options[camel] = true; }
    else {
      if (!values.has(key)) throw new Error(`Unknown option: ${arg}`);
      refuseOtherStep(key, phase);
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      if (key === 'model-capacity') options.modelCapacityAuto = false;
      options[camel] = value;
    }
  }
  // --model alone is enough for the models whose version is known; whether another model was given its version is checked by runDeployment, before any cloud call.
  options.modelVersion ??= versionOf(options.model);
  return options;
}

// Whether a run deploys the app (step 2), the only step that reads FUAM and sets the models the app may read.
export const deploysApp = (options, phase = 'all') => phase !== 'provision' && !options.skipRayfin && !options.whatIf;

// What a run says before it does anything, once its options are accepted: which code it deploys (`build` is { version, commit, commitKnown }, read from the project when it is
// not given), the allow-list it keeps from an earlier run, and what --allow-all-models lets people do.
export function openingLines(options, phase, { reused, build = readBuildInfo(root) } = {}) {
  return [
    buildInfoLine(build),
    ...(reused ? [reused] : []),
    ...(deploysApp(options, phase) && options.allowAllModels ? [`${ALLOW_ALL_WARNING}\n`] : []),
  ];
}

// What is wrong with the combination of options, one sentence each. Checked before any cloud call. The phase tells whether step 2 runs, the only step that reads FUAM.
export function optionProblems(options, phase = 'all') {
  const problems = [...shapeProblems(options), ...capacityEventsProblems(options)];
  if (!/^[a-z0-9]{3,20}$/.test(options.environment)) problems.push('--environment must be 3-20 lowercase letters or digits.');
  if (options.capacityId && options.capacityName) problems.push('Give --capacity-id or --capacity-name, not both.');
  const given = (value) => String(value ?? '').trim() !== '';
  if (options.skipFuam && (given(options.fuamWorkspace) || given(options.fuamModel))) problems.push('--skip-fuam cannot be combined with --fuam-workspace or --fuam-model.');
  else if (given(options.fuamModel) && !given(options.fuamWorkspace)) problems.push('--fuam-model needs --fuam-workspace.');
  else if (deploysApp(options, phase) && !options.skipFuam && !given(options.fuamWorkspace)) problems.push(FUAM_NOT_GIVEN);
  if (Boolean(options.capacityMetricsWorkspaceId) !== Boolean(options.capacityMetricsModelId)) problems.push('--capacity-metrics-workspace-id and --capacity-metrics-model-id go together.');
  for (const [flag, value] of [['--capacity-metrics-workspace-id', options.capacityMetricsWorkspaceId], ['--capacity-metrics-model-id', options.capacityMetricsModelId]]) {
    if (value !== undefined && !GUID.test(value)) problems.push(`${flag} "${value}" is not a GUID.`);
  }
  problems.push(...allowListProblems(options, { required: deploysApp(options, phase) }));
  // Step 1 deploys the model (a run that names a Foundry project of its own does not): one that is not in the list is refused here, with the list, before anything is created.
  if (phase !== 'rayfin' && options.foundryEndpoint === undefined && !isListedModel(options.model)) problems.push(unlistedModelProblem(options.model));
  if (options.foundryEndpoint !== undefined && !PROJECT_ENDPOINT.test(options.foundryEndpoint)) problems.push(`--foundry-endpoint "${options.foundryEndpoint}" is not the address of a Foundry project (https://<account>.services.ai.azure.com/api/projects/<project>).`);
  if (options.foundryEndpoint !== undefined && phase === 'all') {
    if (options.whatIf) problems.push('--what-if previews the Azure part, which --foundry-endpoint leaves out: there is nothing to preview.');
    if (options.skipRayfin) problems.push('--skip-rayfin leaves step 2 out and --foundry-endpoint leaves step 1 out: nothing would be deployed.');
  }
  if (options.whatIf && options.skipAzure) problems.push('--what-if cannot be combined with --skip-azure; it previews Azure only and never deploys Rayfin.');
  if (options.workspaceId !== undefined && !GUID.test(options.workspaceId)) problems.push(`--workspace-id "${options.workspaceId}" is not a GUID.`);
  if (options.servicePrincipal !== undefined && !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,119}$/.test(options.servicePrincipal)) problems.push('--service-principal must start with a letter or digit, use only letters, digits, spaces, ".", "_" and "-", and be at most 120 characters.');
  return problems;
}

// What is wrong with the folder the project is in (Windows only: see projectFolderProblem), as one sentence, or nothing. Every step runs from that folder, so every run is checked,
// before any cloud call and whether or not the preflight is skipped. `where` replaces the folder and the platform, for the tests.
export function folderProblems(where = {}) {
  const found = projectFolderProblem(where.folder ?? root, where.platform);
  return found ? [`${found.problem[0].toUpperCase()}${found.problem.slice(1)}. ${found.fix}`] : [];
}

// ---------- 1. Azure ----------
function currentPrincipal() {
  const account = azJson(['account', 'show']);
  if (account.user?.type === 'servicePrincipal') {
    return { id: azTsv(['ad', 'sp', 'show', '--id', account.user.name, '--query', 'id']), type: 'ServicePrincipal' };
  }
  return { id: azTsv(['ad', 'signed-in-user', 'show', '--query', 'id']), type: 'User' };
}

// The Azure resources whose names an option can choose: [option, the name step 1 records for it, what it is]. A resource group, Foundry account or project cannot be
// renamed, so it is never changed in place.
const RESOURCE_NAMES = [
  ['resourceGroup', 'resourceGroupName', 'resource group'],
  ['foundryName', 'accountName', 'Foundry account'],
  ['foundryProject', 'projectName', 'Foundry project'],
];
const flagFor = (key) => `--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

// A name chosen on the first run is kept on every later run, and another name for the same environment is refused: it would build a second set of resources beside
// the first. With no option nothing is recorded or applied, and the template names everything from the environment, as before.
export function applyRecordedNames(options, state) {
  const azure = state.azure ?? {};
  for (const [key, recordedKey, label] of RESOURCE_NAMES) {
    if (options[key] === undefined) options[key] = azure.chosen?.[key];
    else if (azure[recordedKey] && azure[recordedKey] !== options[key]) {
      throw new Error(`The environment "${options.environment}" already has the ${label} "${azure[recordedKey]}", so ${flagFor(key)} ${options[key]} would build a second set beside it. Use another --environment, or remove this one first: node scripts/teardown.mjs --environment ${options.environment}`);
    }
  }
  options.modelDeployment ??= azure.chosen?.modelDeployment;
}

// The names that were chosen with an option, to be kept for the reruns.
export const chosenNames = (options) => Object.fromEntries(['resourceGroup', 'foundryName', 'foundryProject', 'modelDeployment'].filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));

// A rerun keeps the capacity that is deployed (it may have been lowered to the quota that was free), unless --model-capacity says another, or the run adds another model.
export const rememberedCapacity = (options, state) => (options.modelCapacityAuto && state.azure?.modelCapacity && !movesToAnotherDeployment(options, state) ? String(state.azure.modelCapacity) : options.modelCapacity);

// When less quota is free than the default asks for, the prerequisite checks say what the deployment is made with (and the check above the call says so); never more than that.
export const fittedCapacity = (options, checks) => {
  const fitted = checks.find((entry) => entry.id === 'quota' && entry.capacity);
  return options.modelCapacityAuto && fitted ? String(fitted.capacity) : options.modelCapacity;
};

// What step 1 records about the Azure deployment: its outputs, the tenant, the capacity that was deployed and the names that were chosen.
export const azureRecord = (options, values, tenantId) => {
  const chosen = chosenNames(options);
  return { subscription: options.subscription, tenantId, ...values, modelCapacity: Number(options.modelCapacity), ...(Object.keys(chosen).length ? { chosen } : {}) };
};

// What infra/main.bicep is given. A name is only passed when one was chosen; the template makes the others from the environment name.
export function azureParameters(options, principal) {
  return [
    `environmentName=${options.environment}`, `location=${options.location}`, `modelName=${options.model}`,
    `modelVersion=${options.modelVersion}`, `modelCapacity=${options.modelCapacity}`,
    `deployerPrincipalId=${principal.id}`, `deployerPrincipalType=${principal.type}`,
    ...(options.resourceGroup ? [`resourceGroupName=${options.resourceGroup}`] : []),
    ...(options.foundryName ? [`accountName=${options.foundryName}`] : []),
    ...(options.foundryProject ? [`projectName=${options.foundryProject}`] : []),
    ...(options.modelDeployment ? [`modelDeploymentName=${options.modelDeployment}`] : []),
  ];
}

// A resource group that was chosen must be one this deployment owns. The template tags the group it deploys to, replacing the tags the group had, and teardown deletes a
// group that carries those tags, with everything in it, so a group that belongs to someone else must never get that far. This holds when the preflight was skipped, and a
// lookup that fails stops the deployment instead of letting it through. Without --resource-group the group is made from the environment name and nothing is looked up.
export function ensureOwnResourceGroup(options, run = (args) => az(args, { allowFailure: true })) {
  const name = options.resourceGroup;
  if (!name) return;
  const reason = (result) => String(result.stderr || result.error?.message || '').replace(/\r/g, '').split('\n').find((line) => line.trim() && !/^WARNING/.test(line)) ?? `exit ${result.status}`;
  const exists = run(['group', 'exists', '--name', name, '--subscription', options.subscription, '-o', 'tsv']);
  if (exists.status !== 0) throw new Error(`Could not check whether the resource group "${name}" exists, so nothing was deployed: ${reason(exists)}`);
  if (String(exists.stdout).trim().toLowerCase() !== 'true') return;
  const shown = run(['group', 'show', '--name', name, '--subscription', options.subscription, '-o', 'json']);
  if (shown.status !== 0) throw new Error(`Could not read the tags of the resource group "${name}", so nothing was deployed: ${reason(shown)}`);
  if (!ownsResourceGroup(JSON.parse(shown.stdout || '{}').tags ?? {}, options.environment)) {
    throw new Error(`The resource group "${name}" already exists and is not this deployment's (it is not tagged workload=ai-capacity-planner, environment=${options.environment}). The deployment tags the group it uses and teardown deletes that whole group, so it is not used: choose another --resource-group.`);
  }
}

// The Azure template is given inside the project, where every command of the scripts runs from: no path of this machine goes to az, which on Windows a shell reads.
export const azureBaseArgs = (options, parameters) => ['--subscription', options.subscription, '--location', options.location, '--template-file', path.join('infra', 'main.bicep'), '--parameters', ...parameters];

function deployAzure(options, state) {
  const principal = currentPrincipal();
  ensureOwnResourceGroup(options);
  const tenantId = azTsv(['account', 'show', '--query', 'tenantId']);
  const parameters = azureParameters(options, principal);
  const base = azureBaseArgs(options, parameters);
  if (options.whatIf) {
    step('Azure what-if');
    log('Read-only preview: no role assignment, agent or Fabric item is created.');
    log(az(['deployment', 'sub', 'what-if', '--name', `${options.environment}-foundry`, ...base, '--no-pretty-print', '--query', 'changes[].{change:changeType,resource:resourceId}', '-o', 'table']).stdout);
    return undefined;
  }
  step('Provisioning Azure resources (resource group, Foundry account/project, model deployment, the Azure AI User role)');
  const outputs = azJson(['deployment', 'sub', 'create', '--name', `${options.environment}-foundry`, ...base, '--query', 'properties.outputs']);
  const values = Object.fromEntries(Object.entries(outputs).map(([key, entry]) => [key, entry.value]));
  state.azure = azureRecord(options, values, tenantId);
  saveState(options.environment, state);
  log(`Resource group: ${values.resourceGroupName}\nFoundry project endpoint: ${values.projectEndpoint}\nModel deployment: ${values.modelDeploymentName}`);
  return values;
}

// ---------- 2. Fabric workspace + Rayfin ----------
async function workspacesNamed(request, name) {
  const matches = [];
  let continuation;
  do {
    const list = await request('GET', `/workspaces${continuation ? `?continuationToken=${encodeURIComponent(continuation)}` : ''}`);
    if (list.status !== 200 || !Array.isArray(list.json?.value)) throw new Error(`Could not list Fabric workspaces (HTTP ${list.status}).`);
    matches.push(...list.json.value.filter((workspace) => workspace.displayName === name));
    continuation = list.json.continuationToken;
  } while (continuation);
  return matches;
}

// Returns the workspace to deploy into and whether this run created it (teardown only deletes a workspace the deployment created).
// Without --workspace-id the workspace is looked up by name and created on the capacity (--capacity-id, --capacity-name, or the only active one you can use).
// deps.assertTenant is called before the workspace is created, with the token that creates it already in hand: every request takes its own token, and a sign-in that moved to
// another tenant meanwhile would otherwise create the workspace there, on a capacity of that tenant. The token is taken first and the request is sent with it, so a workspace
// that is created is created in the tenant that was checked, wherever the sign-in goes next (deps.token replaces how the token is taken, for the tests).
export async function ensureWorkspace(options, deps = {}) {
  const request = deps.fabric ?? fabric;
  const say = deps.log ?? log;
  const assertTenant = deps.assertTenant ?? (() => {});
  const takeToken = deps.token ?? (deps.fabric ? () => undefined : () => azureToken('https://api.fabric.microsoft.com'));
  if (options.workspaceId) return { id: options.workspaceId, created: false };
  let capacityId = options.capacityId;
  if (!capacityId) {
    const capacities = await listCapacities(request);
    const picked = options.capacityName ? findCapacityByName(capacities, options.capacityName) : pickCapacity(capacities);
    if (!picked.capacity) throw new Error(options.capacityName ? picked.reason : `${picked.reason}\nPass --capacity-name <name>, --capacity-id <id> (to create a workspace) or --workspace-id <id>.`);
    capacityId = picked.capacity.id;
    say(`Using the Fabric capacity "${picked.capacity.displayName}" (${picked.capacity.sku}, ${picked.capacity.region}).`);
  }
  const matches = await workspacesNamed(request, options.workspaceName);
  if (matches.length > 1) throw new Error('More than one workspace has this name. Select the intended target with --workspace-id.');
  const found = matches[0];
  if (found) { say(`Using the existing Fabric workspace "${found.displayName}" (${found.id}).`); return { id: found.id, name: found.displayName, created: false }; }
  const token = takeToken();
  assertTenant();
  const created = await request('POST', '/workspaces', { displayName: options.workspaceName, capacityId }, token ? { token } : undefined);
  if (created.status >= 300) throw new Error(`Creating the Fabric workspace failed (HTTP ${created.status}): ${JSON.stringify(created.json).slice(0, 400)}`);
  say(`Created the Fabric workspace "${options.workspaceName}" (${created.json.id}).`);
  return { id: created.json.id, name: options.workspaceName, created: true };
}

// With several capacities to choose from and nobody saying which, a person at the terminal is asked once, before anything is created; returns the id they chose.
// Nothing is asked when a workspace or a capacity was named, when only one capacity can be used, or when no person is there (a pipeline, a test): the script then
// goes on to name the options that choose one. The preflight reports a capacity that cannot be listed, so a failure to list it is not reported here.
export async function askForCapacity(options, deps = {}) {
  if (!(deps.interactive ?? canAsk()) || options.workspaceId || options.capacityId || options.capacityName) return undefined;
  let usable;
  try { usable = eligibleCapacities(await listCapacities(deps.fabric ?? fabric)).sort((a, b) => String(a.displayName).localeCompare(String(b.displayName))); } catch { return undefined; }
  if (usable.length < 2) return undefined;
  const index = await (deps.ask ?? askChoice)('More than one Fabric capacity can host the workspace. Which one should it be created on?', usable.map((capacity) => `${describeCapacity(capacity)} ${capacity.id}`));
  if (index === undefined) throw new Error('No Fabric capacity was chosen. Run again and choose one, or pass --capacity-name <name>, --capacity-id <id> or --workspace-id <id>.');
  (deps.log ?? log)(`Using the Fabric capacity "${usable[index].displayName}" (${usable[index].sku}, ${usable[index].region}).`);
  return usable[index].id;
}

// What the state keeps about the workspace as soon as it is known, so that teardown can tell a workspace this deployment created from one it
// found even when a later step fails and the run is repeated (the repeat finds the workspace by its name and no longer "creates" it).
export function recordWorkspace(rayfin, workspace) {
  const known = rayfin?.workspaceId === workspace.id ? rayfin : undefined;
  return { ...(known ?? {}), workspaceId: workspace.id, workspaceCreated: Boolean(known?.workspaceCreated || workspace.created) };
}

// The workspace to deploy into, looked up or created, and recorded. Every request of the look-up takes its own token, so what it found is only this deployment's if the sign-in
// stayed in its tenant: that is checked before the first request, before a workspace is created (with the token that creates it in hand, see ensureWorkspace), and, for one that
// was only looked up, before it is recorded (a workspace of another tenant that was recorded would be reused by the rerun, which looks nothing up again). With a workspace id
// given nothing is looked up, and only the first check is made.
export async function resolveWorkspace(options, state, { assertTenant = () => {}, ensure = ensureWorkspace, save = (current) => saveState(options.environment, current) } = {}) {
  assertTenant();
  const workspace = await ensure(options, { assertTenant });
  if (!options.workspaceId && !workspace.created) assertTenant();
  state.rayfin = recordWorkspace(state.rayfin, workspace);
  save(state);
  return workspace;
}

// What the planner reads, looked up in the tenant: FUAM (the default source, where --fuam-workspace says it is, unless --skip-fuam) and, when asked, the Capacity Metrics model.
// Returns the connectors to declare. FUAM is never looked for without being named: a deployment that does not say where it is stops here, as it does before any call.
export async function resolveSources(options, deps = {}) {
  const request = deps.fabric ?? fabric;
  const say = deps.log ?? log;
  const sources = {};
  if (!options.skipFuam) {
    if (!String(options.fuamWorkspace ?? '').trim()) throw new Error(FUAM_NOT_GIVEN);
    const found = await findFuam(options, request);
    if (!found.model) throw new Error(`${found.reason}\nCheck --fuam-workspace and --fuam-model (node scripts/preflight.mjs shows where this account can read ${FUAM_MODEL_NAME}), or use --skip-fuam to deploy without FUAM.`);
    const fuam = found.model;
    const pipelineId = await findRefreshPipeline(fuam.workspaceId, request);
    sources.fuam = { ...fuam, pipelineId };
    say(`FUAM: ${fuam.modelName} in "${fuam.workspaceName}"${pipelineId ? ', with its refresh pipeline for the link of step 2' : ' (its refresh pipeline Load_Capacity_Metrics_E2E was not found: the app will say which pipeline to run instead of linking to it)'}.`);
  } else say('FUAM is skipped (--skip-fuam): the app will not read it.');
  if (options.capacityMetricsWorkspaceId) {
    sources.capacityMetrics = await describeSemanticModel(options.capacityMetricsWorkspaceId, options.capacityMetricsModelId, request);
    say(`Capacity Metrics model: ${sources.capacityMetrics.modelName} in "${sources.capacityMetrics.workspaceName}" (a source that Microsoft does not support: the app says so wherever it is chosen).`);
  }
  return sources;
}

// The build-time settings of the frontend: where FUAM is refreshed. Written to a file that git does not track, and removed when there is no FUAM to point to.
export function writeFrontendEnv(fuam, file = FRONTEND_ENV_FILE) {
  if (fuam?.workspaceId) fs.writeFileSync(file, frontendEnvText({ workspaceId: fuam.workspaceId, pipelineId: fuam.pipelineId }));
  else fs.rmSync(file, { force: true });
}

// The Rayfin secrets of a run, in the order they are set: what the functions need to reach the advisor, and the models the app may read (a list, or * for every model: always set).
export function agentSecrets(foundryEndpoint, name, allowedModels) {
  return {
    FOUNDRY_PROJECT_ENDPOINT: foundryEndpoint.replace(/\/$/, ''),
    FOUNDRY_AGENT_NAME: name,
    ALLOWED_MODEL_IDS: allowedModels,
  };
}

// The environment of the Rayfin CLI, whose `up` builds the web site: its sign-in, and the commit when only git knows it (APP_COMMIT, see lib/build-info.mjs).
export const rayfinUpEnv = (options, { tenant, token, build = readBuildInfo(root) } = {}) => ({ ...rayfinEnv(options, { tenant, ...(token ? { token } : {}) }), ...buildEnvironment(build) });

async function deployRayfin(options, state, assertTenant = () => {}) {
  const foundryEndpoint = options.foundryEndpoint ?? state.azure?.projectEndpoint;
  if (!foundryEndpoint) throw new Error('No Foundry project is recorded for this environment. Run step 1 first (node scripts/provision.mjs), or give --foundry-endpoint <url> to use a project that already has the agent.');
  const workspace = await resolveWorkspace(options, state, { assertTenant });
  const workspaceId = workspace.id;
  const itemName = options.itemName ?? state.rayfin?.itemName ?? DEFAULT_ITEM_NAME;
  const cli = rayfinCli({ rayfinLogin: options.rayfinLogin });
  // Installing the dependencies of a fresh clone takes minutes, which is time for another terminal to sign in elsewhere: the token below must be the right tenant's.
  assertTenant();
  const env = rayfinUpEnv(options, { tenant: state.azure?.tenantId ?? activeTenant() });

  // The service principal that reads the accelerator is made first: the KQL database must not be asked for a new principal during its first minutes (SETTLE_SECONDS in
  // lib/capacity-events.mjs), and the deployment below takes longer than that. It is recorded at once, so that teardown finds it even if a later step fails.
  const capacityEventsDatabase = options.capacityEventsDatabase ?? DEFAULT_DATABASE;
  let reader;
  if (options.capacityEventsUri) {
    step('Preparing the service principal that reads the Capacity Events accelerator');
    reader = ensureReaderApp({ displayName: options.servicePrincipal ?? state.capacityEvents?.displayName ?? `sp-${options.environment}-capevents` }, state.capacityEvents);
    // Everything but its age is recorded, `created` included (whether this deployment made the app registration): a rerun looks the app up by the recorded id, never by its name, and teardown
    // deletes an app registration that the deployment did not make only while the signed-in principal owns it.
    const { principalCreated, ...record } = reader;
    state.capacityEvents = { ...record, queryUri: options.capacityEventsUri.replace(/\/$/, ''), database: capacityEventsDatabase };
    saveState(options.environment, state);
  }

  step('Looking up what the planner reads (FUAM) and writing it into the app');
  const sources = await resolveSources(options);
  state.fuam = sources.fuam;
  state.capacityMetrics = sources.capacityMetrics;
  saveState(options.environment, state);
  writeFrontendEnv(sources.fuam);
  const declared = planConnectors(fs.readFileSync(rayfinConfigFile, 'utf8'), desiredConnectors(sources));
  if (declared !== undefined) {
    fs.writeFileSync(rayfinConfigFile, declared);
    log('rayfin/rayfin.yml now declares the connectors of this tenant (the ids of FUAM, and of the Capacity Metrics model if you gave one). That file is the one `rayfin up` deploys from: keep these lines out of a shared repository.');
  }

  const configBefore = fs.readFileSync(rayfinConfigFile, 'utf8');
  step('Deploying the Rayfin app (web site, functions, connectors)');
  log(`Running the Rayfin CLI in the project (a dry run first, then the deployment):\n  rayfin up --dry-run --workspace-id ${workspaceId} --item-name ${itemName}\n  rayfin up --yes --workspace-id ${workspaceId} --item-name ${itemName}`);
  exec(process.execPath, [cli, 'up', '--dry-run', '--json', '--workspace-id', workspaceId, '--item-name', itemName], { cwd: appDir, env });
  const out = exec(process.execPath, [cli, 'up', '--yes', '--json', '--workspace-id', workspaceId, '--item-name', itemName], { cwd: appDir, env }).stdout;
  const restored = withoutHostingUrls(configBefore, fs.readFileSync(rayfinConfigFile, 'utf8'));
  if (restored !== undefined) fs.writeFileSync(rayfinConfigFile, restored);
  const receipt = JSON.parse(out.slice(out.indexOf('{')));
  if (receipt.status !== 'success') throw new Error('Rayfin did not report a successful deployment.');
  // Recorded before the later steps so that teardown can find the app even if one of them fails. deployedAt lets the check of the app know that its address is new:
  // the address is behind Azure Front Door, and a new one can take several minutes to start answering.
  state.rayfin = {
    workspaceId, workspaceCreated: state.rayfin.workspaceCreated, itemId: receiptItemId(receipt, itemName, undefined, workspaceId), itemName,
    portalUrl: receipt.deployment?.fabricPortalUrl, hostingUrl: receipt.deployment?.hostingUrl, ...appConnection(receipt, { itemName, workspaceId }), deployedAt: new Date().toISOString(),
    foundryEndpoint: foundryEndpoint.replace(/\/$/, ''),
  };
  saveState(options.environment, state);

  step('Configuring the Rayfin secrets with "rayfin secret set <name> --stdin" (values are not printed)');
  const setSecret = (name, value, detail = '') => {
    exec(process.execPath, [cli, 'secret', 'set', name, '--stdin'], { cwd: appDir, env, input: value });
    log(`  ${name}: set${detail}`);
  };
  const allowed = allowListValue(options);
  if (allowed === undefined) throw new Error('No choice of models for the app is recorded for this run: give --allowed-models <ids> or --allow-all-models.');
  for (const [name, value] of Object.entries(agentSecrets(foundryEndpoint, agentName(), allowed))) setSecret(name, value, name === 'ALLOWED_MODEL_IDS' ? ` (${describeAllowList(options)})` : '');
  // Kept with the rest of the state, so that a rerun that gives neither option reuses the choice instead of being refused.
  state.allowedModels = allowListRecord(options);
  saveState(options.environment, state);

  let capacityEvents;
  if (options.capacityEventsUri) {
    step('Connecting the app to the Capacity Events accelerator (a read-only service principal)');
    assertTenant();
    const connected = await connectCapacityEvents({
      queryUri: options.capacityEventsUri, database: capacityEventsDatabase, displayName: reader.displayName,
    }, state.capacityEvents, { ensureReaderApp: () => reader });
    state.capacityEvents = connected.record;
    saveState(options.environment, state);
    for (const [name, value] of Object.entries(connected.secrets)) setSecret(name, value);
    capacityEvents = { database: connected.record.database, expires: connected.record.secretExpires };
  }
  return { ...state.rayfin, fuam: sources.fuam, capacityEvents, foundryEndpoint };
}

// ---------- main ----------
// The deployed app is asked, with your own sign-ins, whether it works (scripts/smoke.mjs). Returns whether nothing was found wrong.
function checkDeployedApp(options) {
  step('Checking the deployed app (node scripts/smoke.mjs)');
  const result = exec(process.execPath, [path.join(root, 'scripts', 'smoke.mjs'), '--environment', options.environment], { capture: false, allowFailure: true });
  return result.status === 0;
}

// Step 2 reads what step 1 recorded, so without it there is nothing the app could connect to (unless --foundry-endpoint names a project that already has the agent).
function requireProvisioned(options, state) {
  if (state.azure?.projectEndpoint || options.foundryEndpoint) return;
  const known = recordedEnvironments();
  const flag = options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`;
  throw new Error([
    `Step 1 has not finished for the environment "${options.environment}" on this machine (no Azure deployment is recorded), so there is nothing for the Fabric app to connect to.`,
    `Run step 1 first:\n  node scripts/provision.mjs --subscription <id>${flag}`,
    'Or, to use a Foundry project that already has the agent (agent/README.md): --foundry-endpoint <url>.',
    ...(known.length ? [`Environments with a recorded deployment here: ${known.join(', ')}. Pass --environment <name> to use one of them.`] : []),
  ].join('\n'));
}

export function nextStepAfterProvision(options) {
  const flag = options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`;
  return [
    `\nDone. Azure and Microsoft Foundry are provisioned for the environment "${options.environment}"; what step 2 needs is recorded in infra/.deployment/${options.environment}/state.json.`,
    '\nNext, create and deploy the Fabric app with the Rayfin CLI (rayfin up), then set its secrets:',
    `  node scripts/deploy-rayfin.mjs${flag} --fuam-workspace <name or id> --allowed-models <model ids>`,
    'Name the workspace that holds FUAM (node scripts/preflight.mjs shows where this account can read its core model), or use --skip-fuam to deploy without FUAM.',
    'Name the semantic models the app may read: --allowed-models <id>,<id> (a model\'s id is the GUID after /semanticmodels/ in its address in Fabric), or --allow-all-models for every model you can read.',
    'Add --capacity-name <name> or --capacity-id <guid> to create the workspace on a capacity you choose, or --workspace-id <guid> to deploy into a workspace you already have.',
  ];
}

// What the end of step 2 tells a person: where the app is, what it is connected to and what is left for them to do.
// A capacity that is paused makes the app unreachable, and the portal then says nothing about the capacity (QA D-012): the page it opens has no address.
export const PAUSED_CAPACITY = 'If the link opens a "Getting started" page with no Live URL (the Open button is greyed), the Fabric capacity is paused: resume it in the Azure portal, '
  + 'then reload the page after one to two minutes (the app was back 40 seconds and 1.8 minutes after the capacity showed Active, in two tests).';

export function summaryLines(options, result) {
  const flag = options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`;
  return [
    `\nDone. Open the app in Fabric:\n${result.portalUrl}`,
    '\nConnected to',
    `  Foundry project: ${result.foundryEndpoint} (agent ${agentName()})`,
    result.fuam ? `  FUAM: ${result.fuam.modelName} in "${result.fuam.workspaceName}"` : '  FUAM: not connected (--skip-fuam)',
    ...(options.allowAllModels || options.allowedModels !== undefined ? [`  Models the app may read: ${describeAllowList(options)}`] : []),
    result.capacityEvents ? `  Capacity Events: the KQL database "${result.capacityEvents.database}", read by a service principal whose secret expires on ${result.capacityEvents.expires}; run this step again before then to make a new one` : '  Capacity Events: not connected (add --capacity-events-uri to let the planner read the cost of its test queries)',
    '\nNext',
    result.fuam
      ? '  - Each person who uses the app needs read access to FUAM\'s core semantic model (Read and Build, the permissions the Rayfin connector\'s queries need, and a valid data-source credential) and to the models they plan for.'
      : '  - Each person who uses the app needs read access to the models they plan for. Without FUAM the app takes the capacity\'s load typed by hand in step 2 (or read from the Capacity Metrics app, when you connected it).',
    '  - The first message to the Advisor can take up to a minute (the agent loads its Skills); a role assignment made a moment ago can take a few minutes to reach Foundry.',
    `  - ${PAUSED_CAPACITY}`,
    `\nTo update later, run this step again${flag ? ` with${flag}` : ''}; to remove everything this deployment created:\n  node scripts/teardown.mjs${flag} --yes`,
  ];
}

// What a run does, from its options. --foundry-endpoint names a project that already has the agent, so step 1 would only make a second Foundry account and a model deployment
// that the app never uses: a run of both steps leaves it out, as step 2 on its own does (the notebook does the same with foundry_endpoint).
export function applyPhase(options, phase) {
  if (phase === 'provision') options.skipRayfin = true;
  if (phase === 'rayfin' || (phase === 'all' && options.foundryEndpoint !== undefined)) Object.assign(options, { skipAzure: true, skipAgents: true });
  return options;
}

// phase: "all" (deploy.mjs), "provision" (step 1, provision.mjs) or "rayfin" (step 2, deploy-rayfin.mjs). `where` is for the tests: the folder and the platform that the folder is judged on.
export async function runDeployment(argv, phase = 'all', where = {}) {
  const options = parseArgs(argv, phase);
  if (options.help || (phase !== 'rayfin' && !options.subscription)) { console.log(helpText(phase)); process.exitCode = options.help ? 0 : 1; return; }
  // A rerun that gives neither --allowed-models nor --allow-all-models keeps what its environment recorded: that is read (a local file, no call) before the options are judged.
  const reused = deploysApp(options, phase) && /^[a-z0-9]{3,20}$/.test(options.environment) ? applyRecordedAllowList(options, loadState(options.environment)) : undefined;
  const problems = [...optionProblems(options, phase), ...folderProblems(where)];
  if (problems.length) throw new Error(problems.join('\n'));
  for (const line of openingLines(options, phase, { reused })) log(line);
  applyPhase(options, phase);
  if (phase === 'all' && options.foundryEndpoint !== undefined) log('--foundry-endpoint names a project that already has the agent, so step 1 (the Azure resources and the agent) is left out.');
  const state = loadState(options.environment);
  if (phase === 'rayfin') {
    requireProvisioned(options, state);
    options.subscription ??= state.azure?.subscription;
    if (!options.subscription) throw new Error('--subscription <id> is needed: no Azure deployment is recorded for this environment to read it from.');
  }
  // A rerun keeps the names chosen with --resource-group, --foundry-name, --foundry-project and --model-deployment.
  if (!options.skipAzure) applyRecordedNames(options, state);
  if (!options.skipAzure) options.modelCapacity = rememberedCapacity(options, state);
  if (!options.skipAzure && movesToAnotherDeployment(options, state)) {
    log(`This environment already runs the model deployment "${state.azure.modelDeploymentName}". This run adds "${deploymentNameFor(options)}" beside it and moves the agent to it; the old deployment keeps its quota until you delete it. To stay on the old model, run again with its --model.`);
  }
  if (state.azure?.subscription && state.azure.subscription !== options.subscription) {
    throw new Error('This environment belongs to a different subscription. Choose another --environment rather than overwriting its deployment state.');
  }
  // A rerun updates the workspace the environment was deployed into, unless another target is named.
  if (!options.workspaceId && !options.capacityId && !options.capacityName && state.rayfin?.workspaceId) {
    options.workspaceId = state.rayfin.workspaceId;
    log(`Reusing the Fabric workspace recorded for this environment (${options.workspaceId}).`);
  }
  azTsv(['account', 'show', '--query', 'id']);
  // The subscription of the deployment is selected before anything else: the tokens for Fabric and Microsoft Graph, and every az command that is not given --subscription, go to
  // the tenant of the default subscription, and an `az login` adds an account and makes it the default. A subscription that cannot be selected is reported by the preflight.
  exec('az', ['account', 'set', '--subscription', options.subscription], { allowFailure: true });
  // The tenant this deployment belongs to: the one it was provisioned in (a rerun), else the one of the subscription. An `az login` to another tenant while a step runs would
  // send every later call there, so it is looked at again after each long step.
  let tenantId = state.azure?.tenantId;
  const assertTenant = () => { if (tenantId) ensureTenant(tenantId, { environment: options.environment, subscription: options.subscription }); else tenantId = activeTenant(); };
  assertTenant();
  // A long step that fails is looked at once more: when the sign-in has moved to another tenant meanwhile, that is the cause to report, not the "not found" it was answered.
  const guarded = async (work) => {
    try { return await work(); } catch (error) { return explainFailure(error, assertTenant); }
  };
  // With several capacities and nobody saying which, a person at the terminal is asked now, so that the rest can run unattended. The capacities listed are those of the tenant
  // of the default subscription, which is why this comes after the subscription of the deployment is selected.
  if (!options.skipRayfin && !options.whatIf) options.capacityId = (await askForCapacity(options)) ?? options.capacityId;
  if (!options.skipPreflight) {
    step('Checking prerequisites');
    const preflight = await runPreflight(options, { state, progress: log });
    log(formatChecks(preflight.checks, { skipFuam: options.skipFuam }));
    if (!preflight.ok) throw new Error('The prerequisite checks found problems that would stop the deployment (above). Fix them and run again, or pass --skip-preflight to continue anyway.');
    options.modelCapacity = fittedCapacity(options, preflight.checks);
  }
  exec('az', ['account', 'set', '--subscription', options.subscription]);

  if (!options.skipAzure) {
    const outputs = await guarded(() => deployAzure(options, state));
    if (options.whatIf) return;
    if (!outputs) { process.exitCode = 1; return; }
  }
  if (!state.azure?.projectEndpoint && !options.foundryEndpoint) throw new Error('No Azure deployment recorded for this environment. Run without --skip-azure first.');
  if (!options.skipAgents) {
    assertTenant();
    step('Deploying the Foundry Skills and the advisor agent (Microsoft Copilot harness)');
    await guarded(() => exec(process.execPath, [
      path.join(root, 'scripts', 'deploy-agents.mjs'), '--environment', options.environment,
      ...(options.azdPath ? ['--azd-path', options.azdPath] : []),
    ], { capture: false }));
    state.native = loadState(options.environment).native;
  }
  if (!options.skipRayfin) {
    if (phase === 'rayfin') {
      log(`Using ${options.foundryEndpoint ? 'the Foundry project you named' : `what step 1 recorded for "${options.environment}"`}: ${options.foundryEndpoint ?? state.azure.projectEndpoint}.`);
      if (!options.foundryEndpoint && !state.native?.agent) log('\nWARNING: no Foundry agent is recorded for this environment. The advisor will not answer until step 1 (scripts/provision.mjs) has published it.');
    }
    const result = await guarded(() => deployRayfin(options, state, assertTenant));
    const smoked = options.skipSmoke ? undefined : checkDeployedApp(options);
    if (smoked === false) {
      process.exitCode = 1;
      log('\nThe app is deployed, but the check above found a problem. Fix it and check again with:\n  node scripts/smoke.mjs' + (options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`));
    }
    for (const line of summaryLines(options, result)) log(line);
  } else if (phase === 'provision') {
    for (const line of nextStepAfterProvision(options)) log(line);
  } else {
    log('\nDone (Rayfin deployment skipped).');
  }
}

if (isMain(import.meta.url)) {
  runDeployment(process.argv.slice(2)).catch((error) => { console.error(error instanceof Error ? error.message : 'Deployment failed.'); process.exitCode = 1; });
}
