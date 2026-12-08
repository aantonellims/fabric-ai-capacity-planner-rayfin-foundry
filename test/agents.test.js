import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  AZD_EXTENSIONS, agentDir, asList, definitionHash, ensureAzdProject, parseAgentArgs, prepareAzd, publishWithRetry, readAgentDefinition, renderAgentProject, retryTransient, validateSkillPackage,
  verifyPublishedDefinition, warmAzdToken, withAzdOnPath,
} from '../scripts/deploy-agents.mjs';
import { agentAnswers } from '../scripts/lib/agent-check.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const agent = readAgentDefinition();
const versions = Object.fromEntries(agent.skills.map((name, index) => [name, { version: String(index + 3) }]));
const render = (extra = {}) => renderAgentProject(agent, { skillVersions: versions, modelDeployment: 'gpt-5.5', ...extra });
const quiet = () => {};

test('the agent of the repository is what the app and the evals expect', () => {
  assert.equal(agent.kind, 'prompt');
  assert.equal(agent.name, 'cu-planner-advisor');
  assert.equal(agent.harness.type, 'microsoft_copilot_preview');
  assert.deepEqual([...agent.skills].sort(), readdirSync(join(agentDir, 'skills'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(), 'every Skill folder is on the agent, and the other way round');
  const functionTools = agent.tools.filter((tool) => tool.type === 'function').map((tool) => tool.name);
  assert.ok(functionTools.length >= 9 && functionTools.includes('run_forecast') && functionTools.includes('read_probe_costs'));
  assert.equal(new Set(functionTools).size, functionTools.length);
  const toolset = agent.tools.find((tool) => tool.type === 'microsoft_copilot_toolset_preview');
  assert.equal(toolset.defaultConfig.enabled, false, 'every built-in tool is off unless the definition turns it on');
});

// The build script imports the tool contracts of the app from their TypeScript source, which only a Node.js that runs .ts files can do (22.18+ and 24).
const loadsTypeScript = Boolean(process.features?.typescript);
test('agent.json and azure.yaml are the ones the build script writes from the instructions, the tool contracts and the Skills', { skip: loadsTypeScript ? false : 'this Node.js does not run TypeScript files' }, () => {
  const built = spawnSync(process.execPath, [join(agentDir, 'scripts', 'build-azure-yaml.mjs'), '--check'], { encoding: 'utf8', cwd: repoRoot, timeout: 60_000 });
  assert.equal(built.status, 0, `agent.json and azure.yaml must be rebuilt (node agent/scripts/build-azure-yaml.mjs): ${built.stderr}${built.stdout}`);
});

test('the agent that the functions call by default is this one', () => {
  const config = readFileSync(join(repoRoot, 'packages', 'functions', 'src', 'agent-config.ts'), 'utf8');
  assert.match(config, new RegExp(`DEFAULT_AGENT_NAME\\s*=\\s*'${agent.name}'`));
});

test('the options of the agent script are checked, and --azd-path is the older --azd', () => {
  assert.deepEqual({ ...parseAgentArgs([], { azd: 'azd' }), azd: 'azd' }, { environment: 'cuplanner', azd: 'azd' });
  assert.equal(parseAgentArgs(['--azd-path', '/tools/azd']).azd, '/tools/azd');
  assert.equal(parseAgentArgs(['--azd', '/old/azd']).azd, '/old/azd');
  assert.equal(parseAgentArgs(['--render-only', '--skip-skills', '--republish', '--environment', 'team']).renderOnly, true);
  assert.throws(() => parseAgentArgs(['--nope']), /Unknown option: --nope/);
  assert.throws(() => parseAgentArgs(['--environment']), /Missing value for --environment/);
  assert.throws(() => parseAgentArgs(['--environment', 'Bad Name']), /Invalid deployment environment name/);
  // What reaches a command is checked here as it is by the deployment scripts: a path a shell could read as more than text is refused, a plain one with spaces is not.
  for (const hostile of ['C:\\x\\azd.exe" & calc', 'a|b', '%PATH%\\azd', 'a\nb']) assert.throws(() => parseAgentArgs(['--azd-path', hostile]), /--azd-path/, JSON.stringify(hostile));
  assert.throws(() => parseAgentArgs(['--azd', 'a;b']), /--azd-path/);
  assert.equal(parseAgentArgs(['--azd-path', 'C:\\Program Files\\Azure Dev CLI\\azd.exe']).azd, 'C:\\Program Files\\Azure Dev CLI\\azd.exe');
});

// ---------- the Skills ----------
function skillFolder(files, name = 'a-skill') {
  const dir = mkdtempSync(join(tmpdir(), 'cup-skill-'));
  for (const [file, text] of Object.entries(files)) {
    const target = join(dir, file);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, text);
  }
  return { dir, name };
}
const SKILL = (name = 'a-skill', extra = '') => `---\nname: ${name}\ndescription: Does a thing when asked\n---\n# ${name}\n${extra}\n`;

test('every Skill of the agent is a valid package, and its hash changes with any file of it', () => {
  for (const name of agent.skills) assert.match(validateSkillPackage(name, join(agentDir, 'skills', name)), /^[0-9a-f]{64}$/, name);
  const one = skillFolder({ 'SKILL.md': SKILL(), 'references/notes.md': '# notes\n' });
  const two = skillFolder({ 'SKILL.md': SKILL(), 'references/notes.md': '# changed\n' });
  const same = skillFolder({ 'SKILL.md': SKILL(), 'references/notes.md': '# notes\n' });
  try {
    const hash = validateSkillPackage(one.name, one.dir);
    assert.notEqual(hash, validateSkillPackage(two.name, two.dir));
    assert.equal(hash, validateSkillPackage(same.name, same.dir), 'the hash does not depend on where the folder is');
  } finally { for (const folder of [one, two, same]) rmSync(folder.dir, { recursive: true, force: true }); }
});

test('a Skill with a wrong name, a quoted description, a missing reference or a reference outside it is refused', () => {
  const cases = {
    'a name that is not the folder\'s': { files: { 'SKILL.md': SKILL('other-name') }, error: /needs valid unquoted name\/description front matter/ },
    'a quoted description': { files: { 'SKILL.md': '---\nname: a-skill\ndescription: "quoted"\n---\n' }, error: /unquoted name\/description/ },
    'no front matter': { files: { 'SKILL.md': '# a-skill\n' }, error: /front matter/ },
    'a link to a file that is not there': { files: { 'SKILL.md': SKILL('a-skill', '[x](references/missing.md)') }, error: /missing or out-of-package reference: SKILL\.md -> references\/missing\.md/ },
    'a link out of the package': { files: { 'SKILL.md': SKILL('a-skill', '[x](../outside.md)'), '../outside.md': 'x' }, error: /out-of-package reference/ },
  };
  for (const [what, { files, error }] of Object.entries(cases)) {
    const folder = skillFolder(files);
    try { assert.throws(() => validateSkillPackage(folder.name, folder.dir), error, what); } finally { rmSync(folder.dir, { recursive: true, force: true }); rmSync(join(folder.dir, '..', 'outside.md'), { force: true }); }
  }
  const fine = skillFolder({ 'SKILL.md': SKILL('a-skill', '[web](https://example.com/page#top) [anchor](#here) [file](references/a.md#part)'), 'references/a.md': '# a\n' });
  try { assert.doesNotThrow(() => validateSkillPackage(fine.name, fine.dir), 'web links, anchors and links to files of the package are fine'); } finally { rmSync(fine.dir, { recursive: true, force: true }); }
});

// ---------- the agent that is published ----------
test('the rendered agent has the model of this project, the pinned Skills and the tools the app answers, and the azd project points at it', () => {
  const { definition, config } = render();
  assert.equal(definition.model, 'gpt-5.5');
  assert.deepEqual(definition.skills, agent.skills.map((name) => ({ name, version: versions[name].version })));
  assert.equal(definition.instructions, agent.instructions);
  assert.deepEqual(definition.tools, agent.tools);
  assert.deepEqual(Object.keys(definition), ['kind', 'name', 'model', 'harness', 'skills', 'instructions', 'tools']);
  assert.equal(render({ modelDeployment: 'another-deployment' }).definition.model, 'another-deployment', 'the model deployment of the project, not the one in agent.json');
  assert.equal(config.services['ai-project'].endpoint, '${FOUNDRY_PROJECT_ENDPOINT}', 'the project address comes from the azd environment');
  assert.deepEqual(config.services[agent.name], { host: 'azure.ai.agent', project: '.', uses: ['ai-project'], $ref: `agents/${agent.name}.json` });
  assert.equal(config.infra.provider, 'microsoft.foundry');
  assert.equal(definitionHash(render().definition), definitionHash(render().definition));
  assert.notEqual(definitionHash(render().definition), definitionHash(render({ modelDeployment: 'x' }).definition));
  assert.throws(() => render({ modelDeployment: undefined }), /No model deployment is recorded/);
  assert.throws(() => render({ skillVersions: { ...versions, [agent.skills[0]]: { version: 'latest' } } }), /no resolved immutable version/);
  assert.throws(() => render({ skillVersions: {} }), /no resolved immutable version/);
});

test('what the project says it runs is compared with what was rendered, down to the Skill versions, the tools and the built-ins', () => {
  const { definition } = render();
  const published = () => structuredClone(definition);
  assert.doesNotThrow(() => verifyPublishedDefinition(published(), definition));
  assert.throws(() => verifyPublishedDefinition({ ...published(), harness: { type: 'other' } }, definition), /missing the Microsoft Copilot harness/);
  assert.throws(() => verifyPublishedDefinition({ ...published(), kind: 'workflow' }, definition), /missing the Microsoft Copilot harness/);
  assert.throws(() => verifyPublishedDefinition({ ...published(), model: 'gpt-4.1' }, definition), /runs on gpt-4\.1, not on gpt-5\.5/);
  assert.throws(() => verifyPublishedDefinition({ ...published(), model: undefined }, definition), /runs on no model deployment/);
  const older = published();
  older.skills[0].version = '1';
  assert.throws(() => verifyPublishedDefinition(older, definition), /incorrect Skill references/);
  assert.throws(() => verifyPublishedDefinition({ ...published(), skills: definition.skills.slice(1) }, definition), /incorrect Skill references/);
  assert.throws(() => verifyPublishedDefinition({ ...published(), skills: undefined }, definition), /incorrect Skill references/);
  const fewerTools = published();
  fewerTools.tools = fewerTools.tools.filter((tool) => tool.name !== 'run_forecast');
  assert.throws(() => verifyPublishedDefinition(fewerTools, definition), /other function tools than the app calls/);
  const wider = published();
  wider.tools.find((tool) => tool.type === 'microsoft_copilot_toolset_preview').configs.push({ name: 'shell', enabled: true });
  assert.throws(() => verifyPublishedDefinition(wider, definition), /other Copilot built-ins enabled/);
  const opened = published();
  opened.tools.find((tool) => tool.type === 'microsoft_copilot_toolset_preview').defaultConfig = { enabled: true };
  assert.throws(() => verifyPublishedDefinition(opened, definition), /other Copilot built-ins enabled/);
  const snake = published();
  const toolset = snake.tools.find((tool) => tool.type === 'microsoft_copilot_toolset_preview');
  toolset.default_config = toolset.defaultConfig;
  delete toolset.defaultConfig;
  assert.doesNotThrow(() => verifyPublishedDefinition(snake, definition), 'the project may answer with snake_case keys');
});

// ---------- waiting and repeating ----------
test('a refusal is waited for because a role assignment takes minutes, a hiccup is repeated a few times, and anything else stops at once', () => {
  const slept = [];
  const attempts = (failures) => { let count = 0; return () => { count += 1; if (count <= failures.length) throw new Error(failures[count - 1]); return `done after ${count}`; }; };
  const options = { say: quiet, sleep: (ms) => slept.push(ms), waitMs: 20, transientWaitMs: 5 };
  assert.equal(retryTransient(attempts(['HTTP 403 Forbidden', 'PermissionDenied', 'AuthorizationFailed']), options), 'done after 4');
  assert.deepEqual(slept, [20, 20, 20]);
  slept.length = 0;
  assert.equal(retryTransient(attempts(['AzureDeveloperCLICredential: exit status 1', 'ECONNRESET']), options), 'done after 3');
  assert.deepEqual(slept, [5, 5]);
  assert.throws(() => retryTransient(attempts(['the skill is invalid']), options), /the skill is invalid/);
  assert.throws(() => retryTransient(attempts(Array(30).fill('403 Forbidden')), { ...options, refusedAttempts: 3 }), /403 Forbidden/);
  assert.throws(() => retryTransient(attempts(Array(30).fill('503 unavailable')), { ...options, transientAttempts: 3 }), /503/);
});

test('publishing the agent is tried once more when it fails, and then the failure is reported', () => {
  const slept = [];
  let calls = 0;
  assert.equal(publishWithRetry(() => { calls += 1; if (calls === 1) throw new Error('credential'); return 'published'; }, { say: quiet, sleep: (ms) => slept.push(ms), waitMs: 7 }), 'published');
  assert.deepEqual(slept, [7]);
  assert.throws(() => publishWithRetry(() => { throw new Error('still failing'); }, { say: quiet, sleep: quiet }), /still failing/);
});

test('the first token is asked for without the time limit of the extensions, and a failure of it is left to the call that follows', () => {
  const asked = [];
  assert.equal(warmAzdToken((args) => { asked.push(args); return '{}'; }), true);
  assert.deepEqual(asked[0], ['auth', 'token', '--scope', 'https://ai.azure.com/.default', '--output', 'json', '--no-prompt']);
  assert.equal(warmAzdToken(() => { throw new Error('no'); }), false);
});

test('azd lists are read whether azd prints a list, an object with data, or a bare null', () => {
  assert.deepEqual(asList(null, 'x'), []);
  assert.deepEqual(asList([1], 'x'), [1]);
  assert.deepEqual(asList({ data: [2] }, 'x'), [2]);
  assert.throws(() => asList({ nothing: true }, 'Skill list'), /Foundry returned an invalid Skill list/);
});

test('the azd that was chosen goes first on the PATH the extensions use, and one found by name is left alone', () => {
  assert.deepEqual(withAzdOnPath({ PATH: '/usr/bin' }, 'azd'), { PATH: '/usr/bin' });
  const withPath = withAzdOnPath({ Path: ['/old', '/tools', '/other'].join(delimiter) }, join(tmpdir(), 'tools', 'azd'));
  const entries = withPath.Path.split(delimiter);
  assert.equal(entries[0], join(tmpdir(), 'tools'));
  assert.equal(entries.filter((entry) => entry === join(tmpdir(), 'tools')).length, 1);
  assert.ok(entries.includes('/old') && entries.includes('/other'));
});

test('azd is signed in with the Azure CLI account and only the extensions that are missing are installed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cup-azd-'));
  try {
    const calls = [];
    const profile = join(dir, 'profile');
    prepareAzd((args) => { calls.push(args.join(' ')); return args[0] === 'extension' && args[1] === 'list' ? `  ${AZD_EXTENSIONS[0]}   1.0.0\n` : ''; }, profile);
    assert.ok(existsSync(profile));
    assert.deepEqual(calls, ['config set auth.useAzCliAuth true', 'extension list --installed', `extension install ${AZD_EXTENSIONS[1]} --no-prompt`]);
    assert.equal(ensureAzdProject(join(dir, 'render')), true);
    assert.equal(JSON.parse(readFileSync(join(dir, 'render', 'azure.yaml'), 'utf8')).infra.provider, 'microsoft.foundry');
    assert.equal(ensureAzdProject(join(dir, 'render')), false, 'an existing project is kept');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- does the published agent answer ----------
const reply = (status, json) => ({ status, text: async () => JSON.stringify(json) });
const scripted = (...answers) => {
  const calls = [];
  const request = async (url, init) => {
    calls.push(`${init.method} ${String(url).replace(/^.*\/protocols\/openai\//, '')}`);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { request, calls };
};
const ask = (script, extra = {}) => agentAnswers({ projectEndpoint: 'https://a.services.ai.azure.com/api/projects/p/', agentName: 'cu-planner-advisor', token: () => 't', request: script.request, wait: async () => {}, ...extra });

test('an agent that answers is ok, and the message goes to the endpoint of the agent with the token', async () => {
  const script = scripted(reply(200, { id: 'conv_1' }), reply(200, { status: 'completed', output: [] }));
  const seen = [];
  const request = async (url, init) => { seen.push({ url: String(url), auth: init.headers.Authorization, body: init.body }); return script.request(url, init); };
  const answer = await ask({ request });
  assert.equal(answer.ok, true);
  assert.deepEqual(script.calls, ['POST conversations?api-version=v1', 'POST responses?api-version=v1']);
  assert.equal(seen[0].url, 'https://a.services.ai.azure.com/api/projects/p/agents/cu-planner-advisor/endpoint/protocols/openai/conversations?api-version=v1');
  assert.equal(seen[1].auth, 'Bearer t');
  assert.equal(JSON.parse(seen[1].body).conversation, 'conv_1');
});

test('a model the harness refuses is reported at once, with what the harness said', async () => {
  const waits = [];
  const message = "400 Unsupported parameter: 'reasoning.effort' is not supported with this model.";
  const script = scripted(reply(200, { id: 'c' }), reply(200, { status: 'failed', error: { code: 'dependency_request_failed', message } }));
  assert.deepEqual(await ask(script, { wait: async (ms) => { waits.push(ms); } }), { ok: false, kind: 'model', detail: message });
  assert.deepEqual(waits, [], 'asking again would not change it');
  const rejected = scripted(reply(200, { id: 'c' }), reply(400, { error: { message: 'bad request' } }));
  assert.deepEqual(await ask(rejected), { ok: false, kind: 'model', detail: 'bad request' });
});

test('a project that is not ready yet is asked again, and one that never is is reported as refusing or unreachable', async () => {
  const waits = [];
  const late = scripted(reply(403, {}), reply(404, {}), reply(200, { id: 'c' }), reply(200, { status: 'completed' }));
  assert.equal((await ask(late, { wait: async (ms) => { waits.push(ms); } })).ok, true);
  assert.deepEqual(waits, [20_000, 20_000]);
  assert.deepEqual(await ask(scripted(reply(403, {}), reply(403, {}), reply(403, {})), { attempts: 3 }), { ok: false, kind: 'refused', detail: 'HTTP 403' });
  assert.deepEqual(await ask(scripted(reply(503, {}), reply(503, {})), { attempts: 2 }), { ok: false, kind: 'unreachable', detail: 'HTTP 503' });
  const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  assert.deepEqual(await ask(scripted(dropped(), dropped()), { attempts: 2 }), { ok: false, kind: 'unreachable', detail: 'ECONNRESET' });
});
