#!/usr/bin/env node
// Deploys the advisor agent to the Microsoft Foundry project that step 1 (scripts/provision.mjs) created: the three Skills (agent/skills/<name>/SKILL.md), registered with azd as
// versioned Skills of the project, then the agent cu-planner-advisor on the Microsoft Copilot harness, with those versions pinned. What the agent is comes from agent/agent.json,
// which agent/scripts/build-azure-yaml.mjs writes from agent/instructions.md and the tool contracts of the app. Everything is idempotent: a Skill whose files did not change and an agent
// whose definition did not change are left as they are.
//   node scripts/deploy-agents.mjs [--environment <name>] [--azd-path <executable>] [--skip-skills] [--republish] [--render-only]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureTenant, isMain, root } from './lib/cli.mjs';
import { agentAnswers } from './lib/agent-check.mjs';
import { INCONSISTENT_WAIT_MS, NOT_CONSISTENT_CODE, WAITING_FOR_FOUNDRY, isNotConsistent, newBudget, staleProjectMessage } from './lib/foundry-wait.mjs';
import { harnessAdvice } from './lib/model.mjs';
import { valueProblems } from './lib/validate.mjs';

export const agentDir = path.join(root, 'agent');
// The azd project this script renders and deploys from. It is made here and not committed (agent/.gitignore): agent/azure.yaml is the project for working on the agent itself.
export const renderDir = path.join(agentDir, '.deploy');
export const AZD_EXTENSIONS = ['azure.ai.agents', 'azure.ai.skills'];

export const readAgentDefinition = (file = path.join(agentDir, 'agent.json')) => JSON.parse(fs.readFileSync(file, 'utf8'));

export function parseAgentArgs(args, defaults = {}) {
  const options = { environment: 'cuplanner', azd: process.env.AZD_EXECUTABLE || 'azd', ...defaults };
  const values = new Set(['environment', 'azd', 'azd-path']);
  const flags = new Set(['render-only', 'skip-skills', 'republish', 'help']);
  let typedAzd;
  for (let i = 0; i < args.length; i++) {
    const key = args[i].slice(2);
    if (!args[i].startsWith('--') || (!values.has(key) && !flags.has(key))) throw new Error(`Unknown option: ${args[i]}`);
    const name = key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (flags.has(key)) options[name] = true;
    else {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
      options[name] = value;
      if (key === 'azd' || key === 'azd-path') typedAzd = value;
    }
  }
  // --azd-path is the name the deployment scripts give this option; --azd is the older one.
  if (options.azdPath !== undefined) options.azd = options.azdPath;
  // What was typed is checked like the same option of the deployment scripts; the environment variable is the person's own setting.
  const problems = valueProblems({ azdPath: typedAzd });
  if (problems.length) throw new Error(problems.join('\n'));
  if (!/^[a-z0-9]{3,20}$/.test(options.environment)) throw new Error('Invalid deployment environment name.');
  return options;
}

// The files of a Skill package, in a fixed order: [{ file, relative, content }] (paths with "/" whatever the system). A package holds files and folders only.
function* skillFiles(directory, folder = directory) {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) yield* skillFiles(directory, file);
    else if (entry.isFile()) yield { file, relative: path.relative(directory, file).split(path.sep).join('/'), content: fs.readFileSync(file) };
    else throw new Error('Skill packages cannot contain symlinks or special files.');
  }
}

// A hash of every file of a Skill package (its path and its bytes), which is how a changed Skill is told from an unchanged one, here and in the project (see findSameSkillVersion).
export function hashSkillFiles(directory) {
  const hash = createHash('sha256');
  for (const { relative, content } of skillFiles(directory)) hash.update(relative).update(content);
  return hash.digest('hex');
}

// A Skill is a folder with a SKILL.md that has unquoted name and description front matter. Returns the hash of every file (hashSkillFiles).
export function validateSkillPackage(name, directory) {
  const skill = fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  if (!skill.startsWith('---\n') || !new RegExp(`^name: ${name}$`, 'm').test(skill) || !/^description: (?!['"])\S/m.test(skill)) {
    throw new Error(`Skill ${name} needs valid unquoted name/description front matter.`);
  }
  for (const { file, relative, content } of skillFiles(directory)) {
    if (!relative.endsWith('.md')) continue;
    for (const match of content.toString('utf8').matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = match[1].split('#')[0];
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const resolved = path.resolve(path.dirname(file), decodeURIComponent(target));
      const relativeTarget = path.relative(directory, resolved);
      if (relativeTarget.startsWith(`..${path.sep}`) || relativeTarget === '..' || path.isAbsolute(relativeTarget) || !fs.existsSync(resolved)) {
        throw new Error(`Skill ${name} has a missing or out-of-package reference: ${path.relative(directory, file)} -> ${target}`);
      }
    }
  }
  return hashSkillFiles(directory);
}

// The agent as the Foundry project gets it: agent/agent.json with the immutable version of each Skill and the name of the model deployment of this project, and the azd project
// that publishes it. azd gets the address of the project from the environment (FOUNDRY_PROJECT_ENDPOINT).
export function renderAgentProject(agent, { skillVersions, modelDeployment }) {
  if (!modelDeployment) throw new Error('No model deployment is recorded for this environment, so the agent has no model to run on.');
  const skills = (agent.skills ?? []).map((name) => {
    const version = skillVersions[name]?.version;
    if (!/^[1-9]\d*$/.test(String(version))) throw new Error(`Skill ${name} has no resolved immutable version. Register it before rendering.`);
    return { name, version: String(version) };
  });
  const definition = {
    kind: agent.kind, name: agent.name, model: modelDeployment, harness: agent.harness, skills, instructions: agent.instructions, tools: agent.tools,
  };
  const config = {
    name: `${agent.name}-deploy`,
    infra: { provider: 'microsoft.foundry' },
    services: {
      'ai-project': { host: 'azure.ai.project', endpoint: '${FOUNDRY_PROJECT_ENDPOINT}' },
      [agent.name]: { host: 'azure.ai.agent', project: '.', uses: ['ai-project'], $ref: `agents/${agent.name}.json` },
    },
  };
  return { definition, config };
}

// What is published for an agent follows from this rendered definition (instructions, tools, pinned Skill versions).
export const definitionHash = (definition) => createHash('sha256').update(JSON.stringify(definition)).digest('hex');

const toolNames = (tools) => (tools ?? []).filter((tool) => tool?.type === 'function').map((tool) => tool.name).sort();
const enabledBuiltins = (tools) => {
  const toolset = (tools ?? []).find((tool) => tool?.type === 'microsoft_copilot_toolset_preview');
  const configs = Array.isArray(toolset?.configs) ? toolset.configs : [];
  return { fallback: (toolset?.default_config ?? toolset?.defaultConfig)?.enabled, enabled: configs.filter((config) => config.enabled !== false).map((config) => config.name).sort() };
};

// What the project says it runs, against what was rendered: the harness, the model deployment, the pinned Skills, the function tools and the built-ins. An agent that stayed on the
// deployment of an earlier model, or on an earlier Skill, would otherwise be reported as unchanged.
export function verifyPublishedDefinition(published, rendered) {
  if (published?.kind !== 'prompt' || published.harness?.type !== 'microsoft_copilot_preview') throw new Error(`Published ${rendered.name} is missing the Microsoft Copilot harness.`);
  if (published.model !== rendered.model) throw new Error(`Published ${rendered.name} runs on ${published.model ?? 'no model deployment'}, not on ${rendered.model}.`);
  const expected = new Map(rendered.skills.map((skill) => [skill.name, String(skill.version)]));
  if (!Array.isArray(published.skills) || published.skills.length !== expected.size || published.skills.some((skill) => expected.get(skill.name) !== String(skill.version))) {
    throw new Error(`Published ${rendered.name} has incorrect Skill references.`);
  }
  if (JSON.stringify(toolNames(published.tools)) !== JSON.stringify(toolNames(rendered.tools))) throw new Error(`Published ${rendered.name} has other function tools than the app calls.`);
  const wanted = enabledBuiltins(rendered.tools);
  const actual = enabledBuiltins(published.tools);
  if (actual.fallback !== wanted.fallback || JSON.stringify(actual.enabled) !== JSON.stringify(wanted.enabled)) throw new Error(`Published ${rendered.name} has other Copilot built-ins enabled than the definition says.`);
}

const blockingSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// ---------- is it what the project already has? ----------
// A run on a machine or in a notebook session that has no record of an earlier one (a new session, D-020) still must not publish a new version of an agent, or of a Skill, whose content
// is what the project already holds: that only makes another version, and so another agent. The project is asked, and a doubt is settled by publishing, as before.
const plainText = (text) => String(text).replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();
const camelKey = (key) => key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());

// Collects where `actual` does not hold what `wanted` says. `actual` may hold more (the project adds its own fields), keys may be snake_case or camelCase, and text is compared without the
// line ends and trailing spaces that a service may change. Lists are compared in order: the callers put the lists whose order does not matter in a fixed order first.
function holds(wanted, actual, where, differences) {
  if (wanted === null || wanted === undefined) return;
  if (typeof wanted === 'string') {
    if (typeof actual !== 'string' || plainText(wanted) !== plainText(actual)) differences.push(where);
  } else if (Array.isArray(wanted)) {
    if (!Array.isArray(actual) || actual.length !== wanted.length) differences.push(where);
    else wanted.forEach((item, index) => holds(item, actual[index], `${where}[${index}]`, differences));
  } else if (typeof wanted === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) { differences.push(where); return; }
    for (const [key, value] of Object.entries(wanted)) {
      const found = Object.keys(actual).find((name) => camelKey(name) === camelKey(key));
      if (found === undefined) { if (value !== null && value !== undefined) differences.push(`${where}.${key}`); continue; }
      holds(value, actual[found], `${where}.${key}`, differences);
    }
  } else if (wanted !== actual) differences.push(where);
}

// What differs between the agent the project runs and the one this run would publish: the names of the parts (kind, model, harness, instructions, skills, tools), none when the project
// already has it. The instructions and the tool contracts are compared too, not only their names: verifyPublishedDefinition says that the structure is right, this says that nothing changed.
export function definitionDifferences(published, rendered) {
  if (!published || typeof published !== 'object') return ['the published definition could not be read'];
  const differences = [];
  for (const field of ['kind', 'model', 'harness', 'instructions']) holds(rendered[field], published[field], field, differences);
  const skills = (list) => (Array.isArray(list) ? list : []).map((skill) => ({ name: skill?.name, version: String(skill?.version) })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  holds(skills(rendered.skills), skills(published.skills), 'skills', differences);
  const tools = (list) => [...(Array.isArray(list) ? list : [])].sort((a, b) => `${a?.type}:${a?.name ?? ''}`.localeCompare(`${b?.type}:${b?.name ?? ''}`));
  holds(tools(rendered.tools), tools(published.tools), 'tools', differences);
  return [...new Set(differences.map((where) => where.split(/[.[]/)[0]))];
}

// Where the files of a downloaded Skill are: the folder itself, or the one folder in it that holds SKILL.md (an archive may carry its folder). undefined when there is none.
export function skillRootOf(folder) {
  if (fs.existsSync(path.join(folder, 'SKILL.md'))) return folder;
  const inside = fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory() && fs.existsSync(path.join(folder, entry.name, 'SKILL.md')));
  return inside.length === 1 ? path.join(folder, inside[0].name) : undefined;
}

// The version, among `candidates`, whose files are the files this run would register: undefined when none is. `download(version)` returns the folder of the files of a version (undefined
// when it cannot be had), which is hashed as the local package is.
export function findSameSkillVersion({ hash, candidates, download }) {
  for (const version of candidates) {
    let folder;
    try { folder = download(version); } catch (error) { if (error?.code === NOT_CONSISTENT_CODE) throw error; folder = undefined; }
    if (!folder) continue;
    try { if (hashSkillFiles(folder) === hash) return String(version); } catch { /* a package that cannot be read is not this one */ }
  }
  return undefined;
}

// azd prints a bare null, not [], for a list that is empty because nothing was created in the project yet.
export function asList(value, label) {
  const list = value === null ? [] : Array.isArray(value) ? value : value?.data;
  if (!Array.isArray(list)) throw new Error(`Foundry returned an invalid ${label}.`);
  return list;
}
const REFUSED = /\b(401|403)\b|Forbidden|Unauthorized|PermissionDenied|not authorized|AuthorizationFailed/i;
const TRANSIENT = /AzureDeveloperCLICredential|AzureCLICredential|ECONNRESET|ETIMEDOUT|EAI_AGAIN|temporarily unavailable|\b(429|502|503|504)\b/i;
const FOUNDRY_SCOPE = 'https://ai.azure.com/.default';

// The word that makes a failure a hiccup (a credential that was not given in time, a dropped connection, a service that is busy): the first of them, or undefined.
export const hiccupOf = (message) => TRANSIENT.exec(String(message))?.[0];

// What a call to Foundry is waited for. A role assignment made moments ago takes a few minutes to reach Foundry (a refusal, 401/403: up to about eight minutes for a call). A project that was
// deleted and created again with the same name is not consistent for a while (the three answers of lib/foundry-wait.mjs): every call waits for them, because the endpoint flaps and a call
// that worked proves nothing about the next one, but for about six minutes in all, shared by the calls of a run (`budget`), and then the run stops with one message. A credential or network
// hiccup is repeated a few times. A call that writes something is not repeated for a hiccup: it may have been done.
export const WAIT_FOR_READS = ['inconsistent', 'refused', 'hiccup'];
export const WAIT_FOR_WRITES = ['inconsistent', 'refused'];
// A read whose failure is an answer (the agent is not published, the version is not there): only a project that is not consistent is waited for.
export const WAIT_FOR_PROBES = ['inconsistent'];
// The publication is repeated by publishWithRetry, which would repeat a wait for a refusal too: it waits only for a project that is not consistent.
export const WAIT_FOR_PUBLISH = ['inconsistent'];

// The first Foundry calls after the Azure phase can fail for reasons that clear by themselves. Every other error is reported at once. `staleProject` says which deployment the run is about
// ({ environment, account, project }) for the message that ends the wait. The budget counts the time of the calls that failed (in whole seconds) as well as the waits: it is the time
// the run spends, and `now` is for the tests.
export function retryTransient(run, {
  waitFor = WAIT_FOR_READS, refusedAttempts = 24, transientAttempts = 5, waitMs = INCONSISTENT_WAIT_MS, transientWaitMs = 15_000, budget = newBudget(), staleProject, say = console.log,
  sleep = blockingSleep, now = Date.now,
} = {}) {
  const waits = new Set(waitFor);
  let refused = 0;
  let transient = 0;
  for (; ;) {
    const started = now();
    try {
      return run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (waits.has('inconsistent') && isNotConsistent(message)) {
        budget.leftMs -= Math.floor((now() - started) / 1000) * 1000;
        if (budget.leftMs < waitMs) throw Object.assign(new Error(staleProjectMessage(staleProject, message)), { code: NOT_CONSISTENT_CODE, cause: error });
        budget.leftMs -= waitMs;
        say(WAITING_FOR_FOUNDRY);
        sleep(waitMs);
      } else if (waits.has('refused') && REFUSED.test(message) && ++refused < refusedAttempts) {
        say('  waiting for the Azure AI User role assignment to reach Foundry (this can take a few minutes)...');
        sleep(waitMs);
      } else if (waits.has('hiccup') && !REFUSED.test(message) && hiccupOf(message) && ++transient < transientAttempts) {
        say(`  the call failed in a way that usually clears by itself (${hiccupOf(message)}); trying again...`);
        sleep(transientWaitMs);
      } else throw error;
    }
  }
}

// How azd is run: with its output captured (what the caller reads) or shown (the publication, which takes about a minute). azd writes the line of a failure to its output, not to its error stream,
// unless it is asked for JSON, so both streams are kept in both cases: the words of a failure ("404 ... Project not found") decide whether it is waited for. When the output is shown, it is
// written out once azd has ended.
export function azdCommand({ azd, cwd, env, spawn = spawnSync, write = (text, stream) => process[stream].write(text) }) {
  return (commandArgs, capture = true, extraEnv = {}) => {
    const result = spawn(azd, commandArgs, {
      cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: withAzdOnPath({ ...env, ...extraEnv }, azd),
      stdio: [capture ? 'ignore' : 'inherit', 'pipe', 'pipe'],
    });
    if (result.error) throw result.error;
    if (!capture) {
      if (result.stdout) write(result.stdout, 'stdout');
      if (result.stderr) write(result.stderr, 'stderr');
    }
    if (result.status !== 0) throw new Error(`azd ${commandArgs.slice(0, 3).join(' ')} failed: ${[result.stderr, result.stdout].filter((text) => text && String(text).trim()).join('\n').trim().slice(-2000)}`);
    return capture ? result.stdout : '';
  };
}

// The Foundry extensions get their tokens by running `azd auth token` themselves, with ten seconds to answer. The first run for a subscription has to find the subscription's tenant,
// which azd then remembers in its profile. On a slow machine that first run takes longer than ten seconds, is cut off before it can remember anything, and fails again every time.
// The same request is made once here, with no time limit, before the first Foundry call.
export function warmAzdToken(command, scope = FOUNDRY_SCOPE) {
  try {
    command(['auth', 'token', '--scope', scope, '--output', 'json', '--no-prompt']);
    return true;
  } catch {
    return false; // a real credential problem is reported, with its cause, by the Foundry call that follows
  }
}

// Publishing an agent (`azd deploy <agent>`, about a minute) makes azd ask for a token again and again, and one request that is cut off at its ten seconds ends the whole publication
// with "AzureDeveloperCLICredential: exit status 1", although the next try works. Publishing is safe to repeat (an agent that is already there is replaced by the same definition),
// so it is tried once more before the step stops. The message that ends the wait for a project that is not consistent is final: trying again would only wait again.
export function publishWithRetry(run, { attempts = 2, waitMs = 15_000, say = console.log, sleep = blockingSleep } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return run();
    } catch (error) {
      if (attempt >= attempts || error?.code === NOT_CONSISTENT_CODE) throw error;
      say('  publishing the agent failed; it is safe to repeat, so it is tried once more...');
      sleep(waitMs);
    }
  }
}

// The extensions run whichever `azd` comes first on PATH to get that token, so when a particular azd was chosen (--azd-path, for a PATH that only has an older one) it is put
// first there too: the version this script checked is then the one that signs the extensions in.
export function withAzdOnPath(env, azd) {
  if (!/[\\/]/.test(azd)) return env;
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
  const directory = path.resolve(path.dirname(azd));
  return { ...env, [key]: [directory, ...String(env[key] ?? '').split(path.delimiter).filter((entry) => entry && entry !== directory)].join(path.delimiter) };
}

// Signs azd in with the Azure CLI account (the one that created the Azure resources and runs the rest of the deployment) and installs the extensions the Foundry commands come
// from. Both are idempotent and only touch the azd profile directory.
export function prepareAzd(command, profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  command(['config', 'set', 'auth.useAzCliAuth', 'true']);
  const installed = command(['extension', 'list', '--installed']);
  for (const extension of AZD_EXTENSIONS) {
    if (new RegExp(`^\\s*${extension.replace(/\./g, '\\.')}\\s`, 'm').test(installed)) continue;
    console.log(`Installing the azd extension ${extension}...`);
    command(['extension', 'install', extension, '--no-prompt']);
  }
}

// azd only runs inside a project. The full configuration is rendered further down, once the Skill versions are known; a fresh clone has no azure.yaml in the render folder yet,
// so a minimal one lets the azd environment be created first.
export function ensureAzdProject(directory, name = 'cu-planner-advisor-deploy') {
  const file = path.join(directory, 'azure.yaml');
  if (fs.existsSync(file)) return false;
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ name, infra: { provider: 'microsoft.foundry' } }, null, 2));
  return true;
}

// `deps` is for the tests: answers (does the published agent answer), command (azd, in place of the program), root (the folder of the project), activeTenant and sleep (the waits).
export async function deployAgent(args = process.argv.slice(2), { answers = agentAnswers, command: runAzd, root: projectRoot = root, activeTenant, sleep } = {}) {
  const options = parseAgentArgs(args);
  if (options.help) {
    console.log('Usage: node scripts/deploy-agents.mjs [--environment <name>] [--azd-path <executable>] [--skip-skills] [--republish] [--render-only]\n  --azd-path     azd 1.37+, if the one on PATH is older (--azd is the same option under its earlier name)\n  --skip-skills  Use the Skill versions already recorded or published, and register no Skill\n  --republish    publish the agent again even when its rendered definition is unchanged\n  --render-only  Render the azd project without any cloud call');
    return;
  }
  const agentFolder = path.join(projectRoot, 'agent');
  const renderFolder = path.join(agentFolder, '.deploy');
  const stateFile = path.join(projectRoot, 'infra', '.deployment', options.environment, 'state.json');
  if (!fs.existsSync(stateFile)) throw new Error('Deploy the Azure Foundry resources first; no private deployment state was found.');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (!state.azure?.projectEndpoint || !state.azure?.projectResourceId) throw new Error('Deploy the Azure Foundry resources first.');
  const agent = readAgentDefinition(path.join(agentFolder, 'agent.json'));
  const nativeState = state.native ?? { skills: {} };
  nativeState.skills ??= {};
  const azdEnvironment = `${options.environment}-agent`;
  const deploy = !options.renderOnly;
  // What the project runs now (see below), kept for the decision to publish.
  let published;
  const save = () => {
    state.native = nativeState;
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  };
  // azd keeps its own profile for this deployment, so the operator's global azd configuration is never changed.
  const azdConfigDir = process.env.AZD_CONFIG_DIR || path.join(projectRoot, 'infra', '.deployment', 'azd');
  const command = runAzd ?? azdCommand({ azd: options.azd, cwd: renderFolder, env: { ...process.env, AZD_CONFIG_DIR: azdConfigDir, AZD_ALPHA_ENABLE_AGENTS_MANAGED_HARNESS: 'true' } });
  const json = (commandArgs) => JSON.parse(command([...commandArgs, '--output', 'json']));
  // Every call to the project waits for what clears by itself (see retryTransient), and the time spent waiting for a project that is not consistent is one budget for the whole run.
  const budget = newBudget();
  const staleProject = { environment: options.environment, account: state.azure.accountName, project: String(state.azure.projectResourceId).split('/').filter(Boolean).at(-1) };
  const patient = { ...(sleep ? { sleep } : {}), budget, staleProject };
  const foundry = (commandArgs, waitFor) => retryTransient(() => json(commandArgs), { ...patient, waitFor });
  const hashes = Object.fromEntries(agent.skills.map((name) => [name, validateSkillPackage(name, path.join(agentFolder, 'skills', name))]));
  const tenantId = state.azure.tenantId;
  const endpoint = state.azure.projectEndpoint;
  if (deploy) {
    // Run on its own (to change the agent only), azd takes its tokens from the default account of the Azure CLI, which another sign-in may have changed since step 1.
    ensureTenant(tenantId, { environment: options.environment, subscription: state.azure.subscription, read: activeTenant });
    ensureAzdProject(renderFolder);
    const version = /\bversion (\d+)\.(\d+)\.(\d+)/i.exec(command(['version']));
    if (!version || Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < 37)) {
      throw new Error('Deploying the agent requires azd 1.37+ and current microsoft.foundry extensions. Use --azd-path to select a compatible CLI.');
    }
    prepareAzd(command, azdConfigDir);
    if (!fs.existsSync(path.join(renderFolder, '.azure', azdEnvironment, '.env'))) {
      command(['env', 'new', azdEnvironment, '--subscription', state.azure.subscription, '--no-prompt']);
    }
    // The hooks of the azd extensions resolve azd's default environment, not the one --environment names. Without this, the last one that was created is used for every other.
    command(['env', 'select', azdEnvironment]);
    for (const [name, value] of Object.entries({
      FOUNDRY_PROJECT_ENDPOINT: endpoint,
      AZURE_AI_PROJECT_ENDPOINT: endpoint,
      AZURE_AI_PROJECT_ID: state.azure.projectResourceId,
      AZURE_AI_MODEL_DEPLOYMENT_NAME: state.azure.modelDeploymentName,
      AZURE_SUBSCRIPTION_ID: state.azure.subscription,
      ...(tenantId ? { AZURE_TENANT_ID: tenantId } : {}),
    })) command(['env', 'set', name, value, '--environment', azdEnvironment]);
    // The environment the extensions run in, so that the token request below resolves the same subscription and tenant they will.
    warmAzdToken((tokenArgs) => command(tokenArgs, true, { AZURE_SUBSCRIPTION_ID: state.azure.subscription, ...(tenantId ? { AZURE_TENANT_ID: tenantId } : {}), AZURE_ENV_NAME: azdEnvironment }));
    const parents = asList(foundry(['ai', 'skill', 'list', '--project-endpoint', endpoint], WAIT_FOR_READS), 'Skill list');
    // The agent as the project runs it now, when it runs one: which Skill versions it pins, and (below) whether it is already what this run would publish. Not asked for when the
    // agent is to be published again whatever it is. An agent that is not there is an answer (nothing is published); a project that is not known yet is waited for, or this would read
    // "nothing is published" from an endpoint that flaps and publish a new version of an agent that is already there.
    if (!options.republish) {
      try { published = foundry(['ai', 'agent', 'show', agent.name, '--environment', azdEnvironment], WAIT_FOR_PROBES); } catch (error) { if (error?.code === NOT_CONSISTENT_CODE) throw error; published = undefined; }
    }
    const downloads = path.join(azdConfigDir, 'skill-check');
    for (const name of agent.skills) {
      const parent = parents.find((skill) => skill.name === name);
      if (options.skipSkills) {
        const version = nativeState.skills[name]?.version ?? parent?.default_version;
        if (!parent || !/^[1-9]\d*$/.test(String(version))) throw new Error(`Cannot skip unregistered Skill ${name}.`);
        nativeState.skills[name] ??= { version: String(version) };
        continue;
      }
      if (parent && nativeState.skills[name]?.hash === hashes[name]) continue;
      // With no record of this Skill here (a new notebook session) the project may already hold exactly these files: the version that the agent in the project pins, the default and the
      // latest are looked at, and one that has them is used instead of registering a new version (which would make a new version of the agent). A doubt is settled by registering.
      if (parent && !nativeState.skills[name]?.hash) {
        const pinned = published?.versions?.latest?.definition?.skills?.find((skill) => skill?.name === name)?.version;
        const candidates = [...new Set([pinned, parent.default_version, parent.latest_version].filter((version) => /^[1-9]\d*$/.test(String(version))).map(String))];
        const same = findSameSkillVersion({
          hash: hashes[name], candidates,
          download: (version) => {
            const folder = path.join(downloads, `${name}-${version}`);
            fs.rmSync(folder, { recursive: true, force: true });
            foundry(['ai', 'skill', 'download', name, '--version', version, '--output-dir', folder, '--force', '--project-endpoint', endpoint], WAIT_FOR_PROBES);
            return skillRootOf(folder);
          },
        });
        if (same) {
          nativeState.skills[name] = { version: same, hash: hashes[name] };
          save();
          console.log(`Skill ${name}: version ${same} already holds these files, not registered again.`);
          continue;
        }
      }
      const skill = foundry(['ai', 'skill', parent ? 'update' : 'create', name, '--file', path.join(agentFolder, 'skills', name), '--project-endpoint', endpoint], WAIT_FOR_WRITES);
      if (!/^[1-9]\d*$/.test(String(skill.version))) throw new Error(`Skill ${name} returned no immutable version.`);
      nativeState.skills[name] = { version: String(skill.version), hash: hashes[name] };
      save();
      console.log(`Skill ${name}: version ${skill.version}`);
    }
    fs.rmSync(downloads, { recursive: true, force: true });
    save();
  }
  const rendered = renderAgentProject(agent, { skillVersions: nativeState.skills, modelDeployment: state.azure.modelDeploymentName });
  fs.mkdirSync(path.join(renderFolder, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(renderFolder, 'agents', `${agent.name}.json`), JSON.stringify(rendered.definition, null, 2));
  fs.writeFileSync(path.join(renderFolder, 'azure.yaml'), JSON.stringify(rendered.config, null, 2));
  if (deploy) {
    const hash = definitionHash(rendered.definition);
    let unchanged = false;
    if (!options.republish && published) {
      // Publishing the agent takes about a minute, and every publication is a new version of the agent: one that is what this run would publish is left alone. It is that when this machine
      // published the same definition (the hash) and the project still runs it, or, with no such record (a new notebook session), when what the project runs holds the same content.
      try {
        const current = published.versions?.latest;
        verifyPublishedDefinition(current?.definition, rendered.definition);
        const differences = nativeState.agent?.definitionHash === hash ? [] : definitionDifferences(current.definition, rendered.definition);
        if (differences.length) console.log(`${agent.name}: the published version ${current.version ?? ''} differs in ${differences.join(', ')}, so a new version is published.`);
        else {
          console.log(`${agent.name}: unchanged (version ${current.version}), not published again.`);
          nativeState.agent = { name: agent.name, version: current.version, definitionHash: hash };
          save();
          unchanged = true;
        }
      } catch (error) {
        // It no longer matches in structure (another model deployment, a Skill version, a tool): say so, and publish it again below.
        console.log(`${agent.name}: what the project runs is not what this run would publish (${String(error?.message ?? error).replace(/^Published \S+ /, '').replace(/\.$/, '')}), so a new version is published.`);
      }
    }
    if (!unchanged) {
      console.log(`Deploying ${agent.name} with the Microsoft Copilot harness and ${rendered.definition.skills.length} Skills...`);
      publishWithRetry(() => retryTransient(() => command(['deploy', agent.name, '--environment', azdEnvironment, '--no-prompt'], false), { ...patient, waitFor: WAIT_FOR_PUBLISH }), sleep ? { sleep } : {});
      const now = foundry(['ai', 'agent', 'show', agent.name, '--environment', azdEnvironment], WAIT_FOR_READS);
      verifyPublishedDefinition(now.versions?.latest?.definition, rendered.definition);
      nativeState.agent = { name: agent.name, version: now.versions?.latest?.version, definitionHash: hash };
      save();
    }
    // The harness takes an agent on a model it cannot run without a word, and refuses it at the first message: send one now, so that a deployment says so.
    const answer = await answers({ projectEndpoint: endpoint, agentName: agent.name, budget });
    if (answer.ok) console.log(`${agent.name} answers (${answer.seconds.toFixed(0)} s).`);
    else if (answer.kind === 'stale') throw Object.assign(new Error(staleProjectMessage(staleProject, answer.detail)), { code: NOT_CONSISTENT_CODE });
    else if (answer.kind === 'model') throw new Error(`${agent.name} is published, but the Microsoft Copilot harness could not run it on the model deployment "${state.azure.modelDeploymentName}": ${answer.detail}\n${harnessAdvice()}`);
    else console.log(`[warn] ${agent.name} is published, but a message to it could not be sent now (${answer.detail}). A role assignment or a publication of a moment ago can take a few minutes: run node scripts/smoke.mjs --environment ${options.environment} later.`);
  }
  console.log(deploy ? 'The Skills and the advisor agent are deployed.' : 'The agent project was rendered without cloud writes.');
}

if (isMain(import.meta.url)) {
  try {
    await deployAgent();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Deploying the agent failed.');
    process.exitCode = 1;
  }
}
