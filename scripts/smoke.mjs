#!/usr/bin/env node
// Checks a deployed environment from the outside, with your own sign-ins, and says whether the app can work. It changes nothing.
//   node scripts/smoke.mjs [--environment <name>] [--skip-app]
// It reads infra/.deployment/<environment>/state.json (written by scripts/provision.mjs and scripts/deploy-rayfin.mjs), looks at the Azure resources, the agent in the Foundry project, the
// Fabric workspace and app, and the web site, and reads which secrets the app has (names only). Then, when a token that carries the Item.Execute.All permission can be had (see below),
// it asks the deployed app itself: it opens a session on the app, the token exchange the Fabric portal makes for a user, and calls its read-only functions (the version it was built from,
// the models it may read, whether the accelerator is connected), and sends one short message to the advisor. That proves what no other check can: the secrets reached the functions,
// the app is the version of this source, the person who owns the app can call the agent, and the agent answers.
// scripts/deploy-rayfin.mjs runs this at the end.
import fs from 'node:fs';
import path from 'node:path';
import { az, azureToken, exec, fabric, isMain, loadState, log, root, sameTenant, sleep } from './lib/cli.mjs';
import { DEFAULT_ENVIRONMENT, PROJECT_ENDPOINT, agentName } from './deploy.mjs';
import { KEYTAR_REBUILD, keytarProblemIn, rayfinCli, rayfinEnv } from './lib/rayfin.mjs';
import { agentAnswers } from './lib/agent-check.mjs';
import { isNotConsistent, newBudget, staleProjectMessage, waitUntilConsistent } from './lib/foundry-wait.mjs';
import { harnessAdvice } from './lib/model.mjs';
import { buildInfoLine, commitsMatch, readBuildInfo } from './lib/build-info.mjs';

// The app's token exchange accepts a delegated Power BI token that carries this permission (or AppBackend.Execute.All). The Azure CLI cannot issue it (Microsoft Entra answers
// AADSTS65002: the Azure CLI is not pre-authorized for that permission), so the sign-in that does is the Rayfin CLI's own.
export const APP_SCOPE = 'https://analysis.windows.net/powerbi/api/Item.Execute.All';
export const APP_LOGIN = 'npx rayfin login';
// The code of the error that says the app refused the token it was given (HTTP 401 or 403 on the token exchange).
export const TOKEN_REFUSED = 'TOKEN_EXCHANGE_REFUSED';
// The secrets every deployment sets: where the advisor is, and the models the app may read (without the last one the app refuses every model).
export const REQUIRED_SECRETS = ['FOUNDRY_PROJECT_ENDPOINT', 'FOUNDRY_AGENT_NAME', 'ALLOWED_MODEL_IDS'];
const AZURE_AI_USER = '53ca6127-db72-4b80-b1b0-d745d6d5456d';

const HELP = `Usage: node scripts/smoke.mjs [--environment <name>] [--skip-app]

Checks a deployed environment from the outside, with your own sign-ins, and says whether the app can work. Nothing is changed.

  --environment <name>   The environment to check (default "${DEFAULT_ENVIRONMENT}"): the one given to scripts/provision.mjs and scripts/deploy-rayfin.mjs.
  --skip-app             Do not ask the deployed app itself (no session is opened on it); check the cloud resources only.

It checks the Azure resource group, the Foundry account and model deployment, the role of the person who owns the app, the agent in the Foundry project, the Fabric workspace and
app, the web site, and that the app has the secrets the functions need (names only; values are never read). Then it opens a session on the app and calls its read-only functions
(its version against this source, the models it may read, the accelerator), and one of them sends one short message to the advisor. Opening that session needs a token with the Item.Execute.All permission. The Azure CLI cannot issue it, so sign in once with
the Rayfin CLI:  ${APP_LOGIN} --tenant <tenant id>   The smoke test reads that sign-in silently: it never opens a browser, and without it that check is a warning.

The address of the app is behind Azure Front Door. A new one can take several minutes to start answering, so for 15 minutes after a deployment an address that does not answer is
reported as a warning; later it is a failure. A role assignment made a moment ago can take a few minutes to reach Foundry: the advisor is asked again for up to six minutes.
`;

const check = (id, label, status, detail, fix) => ({ id, label, status, detail, ...(fix ? { fix } : {}) });

// ---------- pure parts ----------
// The names in what `rayfin --json secret list` printed (the CLI lists names and timestamps, never values). Whatever shape the list has, a name is found.
export function secretNames(stdout) {
  const text = String(stdout ?? '');
  const start = text.search(/[[{]/);
  if (start < 0) return [];
  try {
    const parsed = JSON.parse(text.slice(start));
    const list = Array.isArray(parsed) ? parsed : (parsed.secrets ?? parsed.items ?? parsed.data ?? []);
    return list.map((entry) => (typeof entry === 'string' ? entry : entry?.name)).filter((name) => typeof name === 'string');
  } catch {
    return [...text.matchAll(/"name"\s*:\s*"([A-Z][A-Z0-9_]+)"/g)].map((match) => match[1]);
  }
}

// What the agent in the project says it is, against what the repository says it should be (agent/agent.json): the harness, the skills by name and the function tools the app answers.
export function agentProblems(published, expected) {
  const definition = published?.versions?.latest?.definition;
  if (!definition) return ['the project has no version of the agent'];
  const problems = [];
  if (definition.kind !== 'prompt' || definition.harness?.type !== 'microsoft_copilot_preview') problems.push('it does not run on the Microsoft Copilot harness');
  const skills = (definition.skills ?? []).map((skill) => skill.name).sort();
  if (JSON.stringify(skills) !== JSON.stringify([...expected.skills].sort())) problems.push(`its Skills are ${skills.join(', ') || 'none'}, not ${[...expected.skills].sort().join(', ')}`);
  const tools = (definition.tools ?? []).filter((tool) => tool.type === 'function').map((tool) => tool.name).sort();
  const wanted = (expected.tools ?? []).filter((tool) => tool.type === 'function').map((tool) => tool.name).sort();
  if (JSON.stringify(tools) !== JSON.stringify(wanted)) problems.push('its function tools are not the ones the app answers (the agent is out of date: run node scripts/deploy-agents.mjs)');
  return problems;
}

// The web site answers behind Azure Front Door. A new address can take minutes: a failure to answer is a warning for 15 minutes after the deployment, a failure after that.
export function hostingVerdict({ status, error }, deployedAt, now = Date.now()) {
  const young = deployedAt && now - Date.parse(deployedAt) < 15 * 60_000;
  if (!error && status >= 200 && status < 400) return { status: 'ok', detail: `the web site answers (HTTP ${status})` };
  if (!error && (status === 401 || status === 403)) return { status: 'ok', detail: `the web site answers and asks for a sign-in (HTTP ${status}), as it should` };
  const what = error ? `no answer (${error})` : `HTTP ${status}`;
  return young
    ? { status: 'warn', detail: `${what}, but the app was deployed less than 15 minutes ago: a new address can take that long`, fix: 'Check again in a few minutes: node scripts/smoke.mjs' }
    : { status: 'fail', detail: what, fix: status === 404 ? 'A 404 from a Fabric app usually means its capacity is paused: resume it in the Azure portal.' : 'Open the app from its item in Fabric, and check the capacity is Active.' };
}

// The version of the deployed app against the version of this source: the same version (and, when both commits are known, the same commit) is ok, another one is a failure that names
// both, and an app that could not be asked is a warning. `deployed` is what the function buildInfo answered, or { error } when it could not be asked.
const COMMIT = /^[0-9a-f]{7,40}$/i;
export function versionVerdict(source, deployed, rerun = 'node scripts/deploy-rayfin.mjs') {
  const here = buildInfoLine(source).replace(/^AI Capacity Planner /, '');
  if (!deployed || deployed.error !== undefined || typeof deployed.version !== 'string' || !deployed.version.trim()) {
    return { status: 'warn', detail: `not asked: the app did not answer buildInfo (${deployed?.error ?? 'no version in its answer'})`, fix: 'An app deployed from an earlier version has no such function: deploy this version again, and run this check again.' };
  }
  const version = deployed.version.trim().replace(/^v/i, '');
  const commit = COMMIT.test(String(deployed.commit ?? '').trim()) ? String(deployed.commit).trim().toLowerCase() : undefined;
  const theirs = `v${version}${commit ? ` (${commit})` : ''}`;
  const compared = Boolean(source.commitKnown && commit);
  if (version === String(source.version).trim() && (!compared || commitsMatch(source.commit, commit))) {
    return { status: 'ok', detail: compared ? `the deployed app is ${theirs}, the same as this source` : `the deployed app is ${theirs}, the same version as this source (a commit could not be compared on both sides)` };
  }
  return { status: 'fail', detail: `the deployed app is ${theirs}, but this source is ${here}`, fix: `Deploy this version (${rerun}), or check out the version that is deployed and check again.` };
}

// What the app says about the models it may read (the function allowedModels): undefined when it did not say.
export function allowListVerdict(answer) {
  if (!['list', 'all', 'not-configured'].includes(answer?.mode)) return undefined;
  if (answer.mode === 'all') return { status: 'ok', detail: 'the app may read every semantic model its owner can read (the deployment was made with --allow-all-models)' };
  if (answer.mode === 'list') {
    const count = Array.isArray(answer.ids) ? answer.ids.length : 0;
    return { status: 'ok', detail: `the app may read ${count} semantic model${count === 1 ? '' : 's'}` };
  }
  return {
    status: 'warn', detail: 'the app refuses every model: it does not have a usable list of the models it may read',
    fix: 'A secret that was set a moment ago takes a few minutes to reach the functions: run this again. If it persists, run step 2 again with --allowed-models <ids> or --allow-all-models.',
  };
}

// What the two calls of the app answered: capacityEventsStatus must answer, and the advisor must reach a Foundry agent (its own errors are told apart).
export function appCallProblems({ status, advisor }) {
  const problems = [];
  if (!status || typeof status.configured !== 'boolean') problems.push('the function capacityEventsStatus did not answer');
  if (!advisor) problems.push('the function agentTurn did not answer');
  else if (advisor.status === 'failed') {
    const code = advisor.errorCode ?? 'error';
    const why = {
      not_configured: 'the secret FOUNDRY_PROJECT_ENDPOINT has not reached the functions yet (a new secret can take a few minutes), or was not set',
      forbidden: 'the person who owns the app has no Azure AI User role on the Foundry project (a role assigned a moment ago can take a few minutes)',
      unauthorized: 'Foundry rejected the sign-in of the app',
      not_found: 'the agent was not found in the project (run node scripts/deploy-agents.mjs)',
    }[code] ?? advisor.errorMessage ?? 'the advisor failed';
    problems.push(`the advisor answered ${code}: ${why}`);
  }
  return problems;
}

// ---------- the checks ----------
const first = (result) => String(result.stderr || result.stdout || '').replace(/\r/g, '').split('\n').filter((line) => line.trim() && !/^WARNING/.test(line)).pop() ?? '';

// Why a request that was dropped failed: Node's fetch only says "fetch failed" and keeps the reason (ENOTFOUND, ECONNRESET, a timeout) in error.cause.
export const networkCause = (error) => error?.cause?.code ?? (error?.name === 'TimeoutError' ? 'timed out' : error?.message ?? 'network error');

// A read that the network can drop. The first call to a Foundry project that was made minutes ago failed once with a bare "fetch failed" and answered when it was run again, so it is
// asked three times, 3 seconds apart. An answer, whatever its status, is not asked again; what is still dropped after that is reported with its cause.
export async function askAgain(call, wait, what) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt === 3) throw new Error(`${what} did not answer (${networkCause(error)})`);
      await wait(3000);
    }
  }
}

export async function runSmoke(options, deps = {}) {
  const state = deps.state ?? loadState(options.environment);
  const run = deps.az ?? ((args) => az(args, { allowFailure: true }));
  const request = deps.fabric ?? fabric;
  const checks = [];
  const attempt = async (id, label, body) => {
    try { checks.push(await body()); } catch (error) { checks.push(check(id, label, 'fail', error instanceof Error ? error.message.split('\n')[0] : String(error))); }
  };
  if (!state.rayfin?.workspaceId && !state.azure) {
    return { checks: [check('state', 'Deployment state', 'fail', `no deployment is recorded for "${options.environment}" on this machine`, `Run node scripts/provision.mjs and node scripts/deploy-rayfin.mjs first${options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`}.`)], ok: false };
  }
  checks.push(check('state', 'Deployment state', 'ok', `${options.environment}: ${state.azure ? 'Azure' : 'no Azure resources of its own'}, ${state.rayfin?.itemId ? 'app deployed' : 'app not deployed yet'}`));
  const foundryEndpoint = state.rayfin?.foundryEndpoint ?? state.azure?.projectEndpoint;

  if (state.azure?.resourceGroupName) {
    const { resourceGroupName: group, subscription, accountName, modelDeploymentName } = state.azure;
    await attempt('azure', 'Azure resources', async () => {
      const shown = run(['group', 'show', '--name', group, '--subscription', subscription, '-o', 'json']);
      if (shown.status !== 0) return check('azure', 'Azure resources', 'fail', `the resource group ${group} cannot be read: ${first(shown)}`, 'Run node scripts/provision.mjs again.');
      const account = run(['cognitiveservices', 'account', 'show', '--name', accountName, '--resource-group', group, '--subscription', subscription, '-o', 'json']);
      if (account.status !== 0) return check('azure', 'Azure resources', 'fail', `the Foundry account ${accountName} cannot be read: ${first(account)}`);
      const deployment = run(['cognitiveservices', 'account', 'deployment', 'show', '--name', accountName, '--resource-group', group, '--deployment-name', modelDeploymentName, '--subscription', subscription, '-o', 'json']);
      if (deployment.status !== 0) return check('azure', 'Azure resources', 'fail', `the model deployment ${modelDeploymentName} cannot be read: ${first(deployment)}`);
      const state1 = JSON.parse(account.stdout).properties?.provisioningState;
      const model = JSON.parse(deployment.stdout);
      return state1 === 'Succeeded' && model.properties?.provisioningState === 'Succeeded'
        ? check('azure', 'Azure resources', 'ok', `${group}: Foundry account ${accountName}, model ${modelDeploymentName} (${model.sku?.capacity}K tokens per minute)`)
        : check('azure', 'Azure resources', 'fail', `the account is ${state1} and the model deployment ${model.properties?.provisioningState}`, 'Wait for the provisioning to end, or run node scripts/provision.mjs again.');
    });
    await attempt('role', 'Azure AI User role', async () => {
      const me = run(['ad', 'signed-in-user', 'show', '--query', 'id', '-o', 'tsv']);
      if (me.status !== 0) return check('role', 'Azure AI User role', 'warn', 'the signed-in user could not be read, so the role was not checked');
      const listed = run(['role', 'assignment', 'list', '--assignee', me.stdout.trim(), '--scope', state.azure.accountResourceId, '--include-inherited', '--query', `[?ends_with(roleDefinitionId, '${AZURE_AI_USER}')].principalId`, '-o', 'json']);
      if (listed.status !== 0) return check('role', 'Azure AI User role', 'warn', `the role assignments could not be read: ${first(listed)}`);
      return JSON.parse(listed.stdout || '[]').length
        ? check('role', 'Azure AI User role', 'ok', 'the signed-in person has it on the Foundry account (the app calls the agent as its owner)')
        : check('role', 'Azure AI User role', 'fail', 'the signed-in person does not have it on the Foundry account', 'The deployment gives it to the person who deploys; give it to the owner of the app in the Azure portal (Access control).');
    });
  }

  if (foundryEndpoint) {
    // A project whose name was used before answers on and off as the earlier one did (404/409) for hours, also after a success (D-030): both calls to it wait for that, six minutes in all.
    const budget = newBudget();
    const about = { environment: options.environment, account: state.azure?.accountName, project: String(foundryEndpoint).replace(/\/$/, '').split('/').at(-1) };
    const sleeping = deps.sleep ?? sleep;
    await attempt('agent', 'Advisor agent', async () => {
      if (!PROJECT_ENDPOINT.test(foundryEndpoint)) return check('agent', 'Advisor agent', 'fail', 'the recorded Foundry address is not a project address');
      const token = (deps.token ?? azureToken)('https://ai.azure.com');
      const answer = await waitUntilConsistent(
        () => askAgain(() => (deps.fetch ?? fetch)(`${foundryEndpoint.replace(/\/$/, '')}/agents/${agentName()}?api-version=v1`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) }), sleeping, 'the Foundry project'),
        { wait: sleeping, say: deps.say ?? log, budget },
      );
      const said = await answer.text();
      if (isNotConsistent(`${answer.status} ${said}`)) return check('agent', 'Advisor agent', 'fail', staleProjectMessage(about, `HTTP ${answer.status} ${said}`));
      if (answer.status === 404) return check('agent', 'Advisor agent', 'fail', `the project has no agent called ${agentName()}`, 'Run node scripts/deploy-agents.mjs.');
      if (answer.status !== 200) return check('agent', 'Advisor agent', 'fail', `the project answered HTTP ${answer.status}`, answer.status === 403 || answer.status === 401 ? 'The signed-in person needs the Azure AI User role on the Foundry account.' : undefined);
      const published = await answer.json();
      const problems = agentProblems(published, JSON.parse(fs.readFileSync(path.join(root, 'agent', 'agent.json'), 'utf8')));
      return problems.length
        ? check('agent', 'Advisor agent', 'fail', problems.join('; '), 'Run node scripts/deploy-agents.mjs.')
        : check('agent', 'Advisor agent', 'ok', `${agentName()} version ${published.versions.latest.version} on ${published.versions.latest.definition.model}, ${published.versions.latest.definition.skills.length} Skills`);
    });
    // The harness takes an agent on a model it cannot run and refuses it only at the first message, so the definition above is not enough.
    if (checks.at(-1)?.id === 'agent' && checks.at(-1).status === 'ok') {
      await attempt('agent-answers', 'Advisor answers', async () => {
        const answer = await (deps.agentAnswers ?? agentAnswers)({ projectEndpoint: foundryEndpoint, agentName: agentName(), token: () => (deps.token ?? azureToken)('https://ai.azure.com'), attempts: 3, budget, ...(deps.fetch ? { request: deps.fetch } : {}) });
        if (answer.ok) return check('agent-answers', 'Advisor answers', 'ok', `a message to ${agentName()} was answered in ${answer.seconds.toFixed(0)} s`);
        if (answer.kind === 'model') return check('agent-answers', 'Advisor answers', 'fail', `the harness could not run the model: ${answer.detail}`, harnessAdvice());
        if (answer.kind === 'stale') return check('agent-answers', 'Advisor answers', 'fail', staleProjectMessage(about, answer.detail));
        return check('agent-answers', 'Advisor answers', 'warn', `no answer to a message yet (${answer.detail})`, 'A role assignment or a publication of a moment ago can take a few minutes: run this again.');
      });
    }
  }

  const rayfin = state.rayfin ?? {};
  if (rayfin.workspaceId) {
    await attempt('fabric', 'Fabric workspace and app', async () => {
      const workspace = await request('GET', `/workspaces/${rayfin.workspaceId}`);
      if (workspace.status !== 200) return check('fabric', 'Fabric workspace and app', 'fail', `the workspace ${rayfin.workspaceId} is not available (HTTP ${workspace.status})`);
      const capacity = (await request('GET', '/capacities')).json?.value?.find((entry) => entry.id === workspace.json.capacityId);
      if (capacity && capacity.state !== 'Active') return check('fabric', 'Fabric workspace and app', 'fail', `the workspace runs on ${capacity.displayName}, which is ${capacity.state}`, 'Resume the capacity in the Azure portal. A paused capacity makes the app unreachable.');
      if (!rayfin.itemId) return check('fabric', 'Fabric workspace and app', 'fail', `the workspace "${workspace.json.displayName}" is there, but no app item is recorded`, 'Run node scripts/deploy-rayfin.mjs.');
      const item = await request('GET', `/workspaces/${rayfin.workspaceId}/items/${rayfin.itemId}`);
      return item.status === 200
        ? check('fabric', 'Fabric workspace and app', 'ok', `"${item.json.displayName}" in "${workspace.json.displayName}"${capacity ? ` on ${capacity.displayName} (${capacity.sku})` : ''}`)
        : check('fabric', 'Fabric workspace and app', 'fail', `the app item ${rayfin.itemId} is not available (HTTP ${item.status})`, 'Run node scripts/deploy-rayfin.mjs.');
    });
  }

  if (rayfin.hostingUrl) {
    await attempt('hosting', 'Web site', async () => {
      let outcome;
      for (let attemptNumber = 1; attemptNumber <= 3; attemptNumber++) {
        try {
          const answer = await (deps.fetch ?? fetch)(rayfin.hostingUrl, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
          outcome = { status: answer.status };
        } catch (error) {
          outcome = { error: error?.cause?.code ?? error?.message ?? 'network error' };
        }
        if (!outcome.error && outcome.status < 500) break;
        await (deps.sleep ?? sleep)(3000);
      }
      const verdict = hostingVerdict(outcome, rayfin.deployedAt);
      return check('hosting', 'Web site', verdict.status, verdict.detail, verdict.fix);
    });
  }

  if (rayfin.itemId) {
    await attempt('secrets', 'Rayfin secrets', async () => {
      const cli = (deps.cli ?? rayfinCli)();
      const result = (deps.exec ?? exec)(process.execPath, [cli, '--json', 'secret', 'list'], { cwd: root, env: deps.env ?? rayfinEnv({}, { tenant: state.azure?.tenantId }), allowFailure: true });
      if (result.status !== 0 || /"status"\s*:\s*"error"/.test(result.stdout)) return check('secrets', 'Rayfin secrets', 'warn', `the secrets of the app could not be listed: ${first(result) || String(result.stdout).slice(0, 200)}`, 'The app may be paused or still starting.');
      const names = secretNames(result.stdout);
      const missing = REQUIRED_SECRETS.filter((name) => !names.includes(name));
      const again = `node scripts/deploy-rayfin.mjs${options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`}`;
      return missing.length
        ? check('secrets', 'Rayfin secrets', 'fail', `the app has no ${missing.join(', ')}`, missing.includes('ALLOWED_MODEL_IDS')
          ? `Run ${again} --allowed-models <ids> (or --allow-all-models): without ALLOWED_MODEL_IDS the app refuses every model.`
          : `Run ${again}.`)
        : check('secrets', 'Rayfin secrets', 'ok', `${names.length} set (${REQUIRED_SECRETS.join(', ')} among them; values are not read)`);
    });
  }

  if (!options.skipApp && rayfin.apiUrl && rayfin.publishableKey && rayfin.itemId) {
    let more = [];
    await attempt('app', 'The app itself', async () => {
      const tenant = state.azure?.tenantId;
      const login = `${APP_LOGIN}${tenant ? ` --tenant ${tenant}` : ''}`;
      const rerun = `node scripts/smoke.mjs${options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`}`;
      const token = await (deps.appToken ?? appToken)(state);
      if (!token) {
        more = [check('version', 'App version', 'warn', 'not asked: the app itself could not be asked (see the line above)')];
        // The sign-in cache of the Rayfin CLI needs keytar, which an install without install scripts does not have: the sign-in that is asked for below cannot be made in this project.
        const missing = (deps.keychainProblem ?? keychainProblem)();
        if (missing) {
          return check('app', 'The app itself', 'warn', `not asked: no token with the Item.Execute.All permission is available, and the Rayfin CLI cannot hold a sign-in in this project (keytar does not load: ${missing})`,
            `Open the app in Fabric and send the Advisor one message instead; or run ${KEYTAR_REBUILD} in the project folder (it downloads a binary from github.com, or builds one: Python and a C++ compiler), sign in once with ${login}, then: ${rerun}`);
        }
        return check('app', 'The app itself', 'warn', 'not asked: no token with the Item.Execute.All permission is available', `Sign in once with ${login}, then: ${rerun} (a notebook session cannot open a browser: open the app in Fabric and send the Advisor one message instead)`);
      }
      const caller = deps.caller ?? ((name, body) => callApp(rayfin, token, name, body));
      try {
        const status = await caller('capacityEventsStatus', {});
        // Which version the app is, and which models it may read: two functions that an app deployed from an earlier version may not have, so a failure to answer is a warning here.
        const redeploy = `node scripts/deploy-rayfin.mjs${options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`}`;
        let source;
        try { source = (deps.source ?? (() => readBuildInfo(root)))(); } catch (error) { source = error; }
        const deployed = await caller('buildInfo', {}).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
        const versionEntry = source instanceof Error
          ? { status: 'warn', detail: `not compared: the version of this source could not be read (${source.message.split('\n')[0]})` }
          : versionVerdict(source, deployed, redeploy);
        const allowed = allowListVerdict(await caller('allowedModels', {}).catch(() => undefined));
        more = [check('version', 'App version', versionEntry.status, versionEntry.detail, versionEntry.fix), ...(allowed ? [check('allowed-models', 'Allowed models', allowed.status, allowed.detail, allowed.fix)] : [])];
        let advisor;
        // A role assigned a moment ago, or a secret set a moment ago, takes a few minutes to reach the function: the advisor is asked again.
        for (let attemptNumber = 1; attemptNumber <= 8; attemptNumber++) {
          advisor = await caller('agentTurn', { request: { items: [{ kind: 'message', text: 'Reply with the single word ready. This is a deployment check, not a question.' }] } });
          if (advisor?.status !== 'failed' || !['forbidden', 'not_configured', 'unauthorized'].includes(advisor.errorCode)) break;
          await (deps.sleep ?? sleep)(45_000);
        }
        const problems = appCallProblems({ status, advisor });
        return problems.length
          ? check('app', 'The app itself', 'fail', problems.join('; '))
          : check('app', 'The app itself', 'ok', `the functions answer, the advisor answered (${advisor.inputTokens} input tokens)${status.configured ? `, and the Capacity Events database ${status.database} is connected` : ', and the Capacity Events accelerator is not connected (optional)'}`);
      } catch (error) {
        // The Rayfin CLI can hold the sign-in of another account or tenant than the one that deployed the app: the app refuses it, which says nothing about the deployment.
        if (error?.code !== TOKEN_REFUSED) throw error;
        more = [check('version', 'App version', 'warn', 'not asked: the app itself could not be asked (see the line above)')];
        return check('app', 'The app itself', 'warn', `not asked: the app did not accept the sign-in of the Rayfin CLI (HTTP ${error.status}), which is probably another account or tenant than the one that deployed it`, `Sign in with the account that deployed the app (npx rayfin login status shows the current one): ${login}, then: ${rerun}`);
      }
    });
    checks.push(...more);
  }
  return { checks, ok: checks.every((entry) => entry.status !== 'fail') };
}

// The module of the Rayfin CLI that holds its sign-in. It is an internal one: it moved from `@microsoft/rayfin-cli/auth` to `@microsoft/rayfin-cli/_internal/auth` (2.0.0), so both are tried.
export async function loadRayfinAuth(importer = (specifier) => import(specifier)) {
  let failure;
  for (const specifier of ['@microsoft/rayfin-cli/_internal/auth', '@microsoft/rayfin-cli/auth']) {
    try {
      return await importer(specifier);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

// The sign-in cache of the Rayfin CLI loads keytar. Without its binary (an install made without install scripts, which is how the deployment installs) the cache can neither be read
// nor written: asking the CLI for a token only makes it say so, or discard a cache that it cannot read. Plain-text token storage, when the person turned it on, needs no keytar.
export const keychainProblem = (probe = keytarProblemIn, env = process.env) => (env.RAYFIN_ENCRYPTION_FALLBACK_ENABLED === 'true' ? undefined : probe(root));

// A token for the app's session: the Azure CLI's when it carries the permission (it does not, as a rule: see APP_SCOPE), else the Rayfin CLI's own sign-in, read silently so that no browser
// is opened in the middle of a deployment. Undefined when neither has one, and when the Rayfin CLI has no keytar to read its sign-in with (it is then not asked).
export async function appToken(state, { run = az, problem = keychainProblem, load = loadRayfinAuth } = {}) {
  const result = run(['account', 'get-access-token', '--scope', APP_SCOPE, '--query', 'accessToken', '-o', 'tsv'], { allowFailure: true });
  if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();
  if (problem()) return undefined;
  // An ambient token is a Fabric token, which the app refuses: it must not stand in for the sign-in.
  const ambient = process.env.RAYFIN_TOKEN;
  delete process.env.RAYFIN_TOKEN;
  try {
    const { ensureAuthenticated } = await load();
    return (await ensureAuthenticated([APP_SCOPE], { tenantId: state.azure?.tenantId, silent: true })).token;
  } catch {
    return undefined;
  } finally {
    if (ambient !== undefined) process.env.RAYFIN_TOKEN = ambient;
  }
}

// Calls a function of the deployed app the way the browser does: the token exchange of the Fabric portal, then POST functions/<name>/invoke.
export async function callApp(rayfin, entraToken, name, body) {
  const apiUrl = rayfin.apiUrl.endsWith('/') ? rayfin.apiUrl : `${rayfin.apiUrl}/`;
  const common = { 'X-Publishable-Key': rayfin.publishableKey, 'x-ms-workload-resource-moniker': rayfin.itemId };
  const brokered = await fetch(`${apiUrl}api/auth/v1/brokered/token`, { method: 'POST', headers: { authorization: `Bearer ${entraToken}`, ...common }, redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (!brokered.ok) {
    const message = `the token exchange of the app failed (HTTP ${brokered.status})`;
    throw brokered.status === 401 || brokered.status === 403 ? Object.assign(new Error(message), { code: TOKEN_REFUSED, status: brokered.status }) : new Error(message);
  }
  const session = (await brokered.json()).accessToken;
  const response = await fetch(`${apiUrl}functions/${name}/invoke`, { method: 'POST', headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json', ...common }, body: JSON.stringify(body), signal: AbortSignal.timeout(200_000) });
  const json = await response.json().catch(() => undefined);
  if (!response.ok) {
    const reason = json?.errors?.[0];
    throw new Error(`the function ${name} answered HTTP ${response.status}${reason ? ` (${[reason.errorCode, reason.message].filter(Boolean).join(': ')})` : ''}`);
  }
  return json?.output ?? json;
}

const MARKS = { ok: '[ ok ]', warn: '[warn]', fail: '[FAIL]' };
export function formatSmoke(checks) {
  const width = Math.max(...checks.map((entry) => entry.label.length));
  const lines = checks.map((entry) => {
    const head = `  ${MARKS[entry.status]} ${entry.label.padEnd(width)}  ${entry.detail}`;
    return entry.fix && entry.status !== 'ok' ? `${head}\n         -> ${entry.fix}` : head;
  });
  const failed = checks.filter((entry) => entry.status === 'fail').length;
  lines.push(failed ? `\n${failed} problem${failed > 1 ? 's' : ''} found.` : '\nNo problem found.');
  return lines.join('\n');
}

function parseSmokeArgs(argv) {
  const options = { environment: DEFAULT_ENVIRONMENT };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help') options.help = true;
    else if (argv[i] === '--skip-app') options.skipApp = true;
    else if (argv[i] === '--environment') {
      options.environment = argv[++i];
      if (!options.environment || options.environment.startsWith('--')) throw new Error('Missing value for --environment');
    } else throw new Error(`Unknown option: ${argv[i]}`);
  }
  if (!/^[a-z0-9]{3,20}$/.test(options.environment)) throw new Error('--environment must be 3-20 lowercase letters or digits.');
  return options;
}

if (isMain(import.meta.url)) {
  (async () => {
    const options = parseSmokeArgs(process.argv.slice(2));
    if (options.help) { console.log(HELP); return; }
    const state = loadState(options.environment);
    // The checks ask the Azure CLI, which signs in to the tenant of its default subscription: say so when that is not the tenant of the deployment.
    const tenant = state.azure?.tenantId;
    if (tenant) {
      const current = az(['account', 'show', '--query', 'tenantId', '-o', 'tsv'], { allowFailure: true }).stdout.trim();
      if (current && !sameTenant(current, tenant)) throw new Error(`The Azure CLI is signed in to the tenant ${current}, but "${options.environment}" belongs to ${tenant}: az login --tenant ${tenant}`);
    }
    const result = await runSmoke(options, { state });
    log(formatSmoke(result.checks));
    process.exitCode = result.ok ? 0 : 1;
  })().catch((error) => { console.error(error instanceof Error ? error.message : 'The check failed.'); process.exitCode = 1; });
}
