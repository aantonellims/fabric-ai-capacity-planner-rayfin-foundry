import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  AZD_EXTENSIONS, WAIT_FOR_PROBES, WAIT_FOR_PUBLISH, WAIT_FOR_READS, WAIT_FOR_WRITES, agentDir, asList, azdCommand, definitionHash, ensureAzdProject, hiccupOf, parseAgentArgs, prepareAzd,
  publishWithRetry, readAgentDefinition, renderAgentProject, retryTransient, validateSkillPackage, verifyPublishedDefinition, warmAzdToken, withAzdOnPath,
} from '../scripts/deploy-agents.mjs';
import { isNotConsistent, waitUntilConsistent } from '../scripts/lib/foundry-wait.mjs';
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

// ---------- a project that was deleted and created again with the same name (D-030) ----------
// The three answers the Foundry service gave, measured, for a project that still held what an earlier project of the same name had left.
const STALE = {
  project: 'azd ai skill update failed: ERROR: POST https://aif-x.services.ai.azure.com/api/projects/p/skills/x/versions  RESPONSE 404: 404 Not Found  ERROR CODE: NotFound  {"error":{"code":"NotFound","message":"Project not found"}}',
  subdomain: 'azd ai skill list failed: ERROR: GET https://aif-x.services.ai.azure.com/api/projects/p/skills  RESPONSE 404: 404 Not Found  ERROR CODE: ResourceNotFound  {"error":{"code":"ResourceNotFound","message":"Subdomain does not map to a resource."}}',
  identity: 'azd deploy cu-planner-advisor failed: ERROR: POST https://aif-x.services.ai.azure.com/api/projects/p/agents/cu-planner-advisor/versions  RESPONSE 409: 409 Conflict  ERROR CODE: conflict  {"error":{"code":"conflict","message":"The project workspace identity changed during version creation. Read the current agent and retry."}}',
};
const failing = (failures) => { let count = 0; return () => { count += 1; if (count <= failures.length) throw new Error(failures[count - 1]); return `done after ${count}`; }; };
// What the message that ends the wait quotes of an answer: its last 300 characters, on one line (the words of the service are at the end; the address that was called is at the start).
const lastWords = (text) => { const line = text.replace(/\s+/g, ' ').trim(); return line.length > 300 ? `...${line.slice(-297)}` : line; };

test('the three answers of a project that still holds an earlier one are told from every other 404 and 409, and from the same words in an answer of another status', () => {
  for (const [what, message] of Object.entries(STALE)) assert.equal(isNotConsistent(message), true, what);
  const others = [
    'azd ai skill download failed: ERROR: GET https://aif-x.services.ai.azure.com/api/projects/p/skills/x/versions/9  RESPONSE 404: 404 Not Found  ERROR CODE: NotFound  {"error":{"code":"NotFound","message":"Skill version not found"}}',
    'azd ai agent show failed: ERROR: GET https://aif-x.services.ai.azure.com/api/projects/p/agents/cu-planner-advisor  RESPONSE 404: 404 Not Found  ERROR CODE: ResourceNotFound  {"error":{"code":"ResourceNotFound","message":"Agent not found"}}',
    'ERROR: GET https://aif-x.services.ai.azure.com/api/projects/p/deployments/gpt  RESPONSE 404: 404 Not Found  {"error":{"code":"DeploymentNotFound","message":"The deployment was not found"}}',
    'ERROR: GET https://aif-x.services.ai.azure.com/nothing  RESPONSE 404: 404 page not found',
    'azd deploy x failed: ERROR: POST .../agents/x/versions  RESPONSE 409: 409 Conflict  ERROR CODE: conflict  {"error":{"code":"conflict","message":"The version already exists."}}',
    'azd deploy x failed: ERROR: RESPONSE 409: 409 Conflict  {"error":{"code":"conflict","message":"Another operation is in progress on this agent."}}',
    'azd ai skill list failed: getaddrinfo ENOTFOUND wrong-account.services.ai.azure.com',
    'ERROR: POST https://aif-x.services.ai.azure.com/api/projects/p/skills  RESPONSE 400: 400 Bad Request  {"error":{"code":"BadRequest","message":"Project not found in the request"}}',
    // The words of one answer with the status of the other, and the words with no status at all or with the number inside another one.
    'RESPONSE 409: 409 Conflict  {"error":{"message":"Project not found"}}',
    'RESPONSE 404: 404 Not Found  {"error":{"message":"The project workspace identity changed during version creation."}}',
    'RESPONSE 500: 500 Internal Server Error  {"error":{"message":"Subdomain does not map to a resource."}}',
    'Project not found',
    'the project workspace identity changed during version creation',
    'RESPONSE 1404: Project not found',
    'RESPONSE 404: NotProject not found',
    'RESPONSE 404: Project\nnot found',
    '', undefined, null, 404, 409,
  ];
  for (const message of others) assert.equal(isNotConsistent(message), false, String(message));
  // Odd bodies around the words are still those answers: other case, HTML, a long body, a body with more than one status in it.
  for (const message of ['RESPONSE 404: PROJECT NOT FOUND', '<html><body>404 Project not found</body></html>', `RESPONSE 404: ${'x'.repeat(50_000)} Project not found`, 'RESPONSE 409: 409 Conflict (was 404) The Project Workspace Identity Changed during version creation']) {
    assert.equal(isNotConsistent(message), true, message.slice(0, 60));
  }
});

test('a project that still holds an earlier one is waited for, on each of the three answers, for about six minutes in all, and then the run says what to do in one message (D-030)', () => {
  const said = [];
  const slept = [];
  const options = { say: (line) => said.push(line), sleep: (ms) => slept.push(ms) };
  assert.equal(retryTransient(failing([STALE.project, STALE.subdomain, STALE.identity]), options), 'done after 4');
  assert.deepEqual(slept, [20_000, 20_000, 20_000]);
  assert.equal(said[0], '  waiting for the Foundry service: it answers 404 or 409 for a while when a project of the same name was deleted and created again (this can take a few minutes)...');
  // The endpoint flaps: a wait is no proof, so the time is bounded, and the last answer ends it, with which deployment it is about.
  slept.length = 0;
  const about = { environment: 'cupqas', account: 'aif-cupqas-a5cqy5', project: 'proj-cupqas' };
  for (const answer of Object.values(STALE)) {
    slept.length = 0;
    assert.throws(() => retryTransient(failing(Array(60).fill(answer)), { ...options, staleProject: about }), (error) => {
      assert.equal(error.code, 'FOUNDRY_NOT_CONSISTENT');
      assert.equal(error.message, 'The Microsoft Foundry service still holds data of an earlier project with this name (environment "cupqas", account aif-cupqas-a5cqy5, project proj-cupqas): '
        + 'it answers 404/409 for a while after a project is deleted and created again. Use another --environment name (for example cupqas2) for the new deployment, or try again later '
        + `(it was still there after 8 hours in one measurement). Nothing was deleted.\nThe last answer of the service: ${lastWords(answer)}`);
      assert.equal(error.cause.message, answer);
      return true;
    });
    assert.equal(slept.length, 18);
    assert.equal(slept.reduce((sum, ms) => sum + ms, 0), 6 * 60_000);
  }
  // Without what is known about the deployment the message still says what to do; what is odd in it cannot break the line.
  assert.throws(() => retryTransient(failing(Array(60).fill(STALE.project)), { ...options, staleProject: undefined }), /^Error: The Microsoft Foundry service still holds data of an earlier project with this name: it answers 404\/409.*\(for example <environment>2\)/s);
  assert.throws(() => retryTransient(failing(Array(60).fill(STALE.project)), { ...options, staleProject: { environment: 'a\nb"c', account: 'x\r\ny\u0085z\u009b', project: '\u0000p' } }), (error) => {
    const [first, last, ...rest] = error.message.split('\n');
    assert.deepEqual(rest, []);
    assert.match(first, /\(environment "a b"c", account x y z, project p\)/);
    assert.match(last, /^The last answer of the service: /);
    return true;
  });
});

test('the six minutes are shared by every call of a run, not given to each: a call that waited leaves the others less', () => {
  const slept = [];
  const budget = { leftMs: 6 * 60_000 };
  const options = { say: quiet, sleep: (ms) => slept.push(ms), budget };
  assert.equal(retryTransient(failing(Array(10).fill(STALE.subdomain)), options), 'done after 11');
  assert.equal(budget.leftMs, 8 * 20_000);
  assert.throws(() => retryTransient(failing(Array(60).fill(STALE.identity)), options), (error) => error.code === 'FOUNDRY_NOT_CONSISTENT');
  assert.equal(slept.length, 18, 'ten waits and eight, not ten and eighteen');
  assert.equal(budget.leftMs, 0);
  assert.throws(() => retryTransient(failing([STALE.project]), options), (error) => error.code === 'FOUNDRY_NOT_CONSISTENT', 'and a later call has none left: its first such answer ends the run');
  assert.equal(slept.length, 18);
  // A call that is not given a budget has the whole of one.
  slept.length = 0;
  assert.throws(() => retryTransient(failing(Array(60).fill(STALE.project)), { say: quiet, sleep: (ms) => slept.push(ms) }), (error) => error.code === 'FOUNDRY_NOT_CONSISTENT');
  assert.equal(slept.length, 18);
});

test('every other 404 and 409 is reported at once, with no wait, whatever the call is waited for', () => {
  const others = [
    'azd ai skill download failed: ERROR: GET .../skills/x/versions/9  RESPONSE 404: 404 Not Found  {"error":{"code":"NotFound","message":"Skill version not found"}}',
    'azd ai agent show failed: ERROR: GET .../agents/cu-planner-advisor  RESPONSE 404: 404 Not Found  {"error":{"code":"ResourceNotFound","message":"Agent not found"}}',
    'azd deploy x failed: ERROR: POST .../agents/x/versions  RESPONSE 409: 409 Conflict  {"error":{"code":"conflict","message":"The version already exists."}}',
    'azd ai skill list failed: getaddrinfo ENOTFOUND wrong-account.services.ai.azure.com',
    'RESPONSE 400: 400 Bad Request  {"error":{"message":"Project not found in the request"}}',
    'RESPONSE 409: 409 Conflict  {"error":{"message":"Project not found"}}',
  ];
  for (const waitFor of [WAIT_FOR_READS, WAIT_FOR_WRITES, WAIT_FOR_PROBES]) {
    for (const message of others) {
      const slept = [];
      assert.throws(() => retryTransient(failing([message]), { say: quiet, sleep: (ms) => slept.push(ms), waitFor }), (error) => error.message === message, message);
      assert.deepEqual(slept, [], `no wait for: ${message}`);
    }
  }
});

test('the six minutes are the time the run spends, not only the waits: a call that fails after a minute uses that minute too, and a clock that is not there counts nothing (D-030 review)', () => {
  let clock = 0;
  const now = () => clock;
  const slept = [];
  const slow = () => { clock += 70_000; throw new Error(STALE.project); };
  assert.throws(() => retryTransient(slow, { say: quiet, sleep: (ms) => { slept.push(ms); clock += ms; }, now }), (error) => error.code === 'FOUNDRY_NOT_CONSISTENT');
  assert.equal(slept.length, 4, 'a call of 70 seconds and a wait of 20 make 90: four of them are 6 minutes');
  // A call that takes less than a second counts for nothing, so that the number of waits does not depend on how fast the machine is.
  slept.length = 0;
  clock = 0;
  const quick = () => { clock += 900; throw new Error(STALE.identity); };
  assert.throws(() => retryTransient(quick, { say: quiet, sleep: (ms) => { slept.push(ms); clock += ms; }, now }), (error) => error.code === 'FOUNDRY_NOT_CONSISTENT');
  assert.equal(slept.length, 18);
});

test('a persistent refusal is waited for by each call as before, but the publication is not waited for twice over: it is tried once more, as it was before the wait for a project that holds an earlier one existed', () => {
  assert.deepEqual(WAIT_FOR_PUBLISH, ['inconsistent']);
  const slept = [];
  let runs = 0;
  const publication = () => publishWithRetry(() => retryTransient(() => { runs += 1; throw new Error('azd deploy a failed: RESPONSE 403: 403 Forbidden'); }, { say: quiet, sleep: (ms) => slept.push(ms), waitFor: WAIT_FOR_PUBLISH }), { say: quiet, sleep: (ms) => slept.push(ms) });
  assert.throws(publication, /403 Forbidden/);
  assert.equal(runs, 2);
  assert.deepEqual(slept, [15_000]);
});

test('an answer of that kind stays that kind when its text also holds a word that marks a hiccup, and a hiccup says which word made it one', () => {
  const noisy = `${STALE.subdomain}\nAzureDeveloperCLICredential: exit status 1 (503)`;
  const slept = [];
  assert.equal(retryTransient(failing(Array(7).fill(noisy)), { say: quiet, sleep: (ms) => slept.push(ms) }), 'done after 8');
  assert.deepEqual(slept, Array(7).fill(20_000), 'more than the five tries, fifteen seconds apart, that a hiccup gets');
  const said = [];
  retryTransient(failing(['ECONNRESET', 'ERROR: RESPONSE 503: 503 Service Unavailable', 'azd failed: AzureDeveloperCLICredential: exit status 1']), { say: (line) => said.push(line), sleep: quiet });
  assert.deepEqual(said, [
    '  the call failed in a way that usually clears by itself (ECONNRESET); trying again...',
    '  the call failed in a way that usually clears by itself (503); trying again...',
    '  the call failed in a way that usually clears by itself (AzureDeveloperCLICredential); trying again...',
  ]);
  // None of the three answers holds such a word by itself: it is not what the hiccup class matched in the run that gave up after a minute.
  for (const message of Object.values(STALE)) assert.equal(hiccupOf(message), undefined, message.slice(0, 40));
  assert.equal(hiccupOf('the service is temporarily unavailable'), 'temporarily unavailable');
});

test('what a call waits for is chosen by the caller: a write is waited for like a read, except that a hiccup is not repeated (it may have been done), and a probe waits only for a project that still holds an earlier one', () => {
  const slept = [];
  const write = { say: quiet, sleep: (ms) => slept.push(ms), waitFor: WAIT_FOR_WRITES };
  assert.throws(() => retryTransient(failing(['AzureDeveloperCLICredential: exit status 1', 'ECONNRESET']), write), /AzureDeveloperCLICredential/);
  assert.throws(() => retryTransient(failing(['503 unavailable']), write), /503/);
  assert.deepEqual(slept, []);
  assert.equal(retryTransient(failing([STALE.project]), write), 'done after 2');
  assert.equal(retryTransient(failing(['403 Forbidden']), write), 'done after 2');
  assert.deepEqual(slept, [20_000, 20_000]);
  slept.length = 0;
  const probe = { say: quiet, sleep: (ms) => slept.push(ms), waitFor: WAIT_FOR_PROBES };
  assert.throws(() => retryTransient(failing(['403 Forbidden']), probe), /403 Forbidden/);
  assert.throws(() => retryTransient(failing(['ECONNRESET']), probe), /ECONNRESET/);
  assert.equal(retryTransient(failing([STALE.identity]), probe), 'done after 2');
  assert.deepEqual(slept, [20_000]);
});

test('azd is run with its output captured or shown, and both of its streams are kept either way: the line of a failure is on its output unless it is asked for JSON, and its words decide whether the failure is waited for', () => {
  const calls = [];
  const written = [];
  const results = [
    { status: 0, stdout: '{"a":1}', stderr: '' },
    { status: 0, stdout: 'Deploying...\n', stderr: 'a warning\n' },
    { status: 1, stdout: `Deploying...\n${STALE.identity.replace(/^azd deploy cu-planner-advisor failed: /, '')}\n`, stderr: 'WARNING: a warning only\n' },
    { status: 1, stdout: 'out', stderr: '' },
    { status: 1, stdout: '', stderr: 'ERROR: on the error stream' },
  ];
  const spawn = (command, args, options) => { calls.push({ command, args, cwd: options.cwd, stdio: options.stdio, env: options.env }); return results[calls.length - 1]; };
  const run = azdCommand({ azd: 'azd', cwd: '/render', env: { PATH: '/bin', AZD_CONFIG_DIR: '/profile' }, spawn, write: (text, stream) => written.push([stream, text]) });
  assert.equal(run(['ai', 'skill', 'list'], true, { AZURE_ENV_NAME: 'e' }), '{"a":1}');
  assert.deepEqual(calls[0].stdio, ['ignore', 'pipe', 'pipe']);
  assert.deepEqual(calls[0].env, { PATH: '/bin', AZD_CONFIG_DIR: '/profile', AZURE_ENV_NAME: 'e' });
  assert.equal(calls[0].cwd, '/render');
  assert.deepEqual(written, [], 'what is captured is not written out');
  assert.equal(run(['deploy', 'a', '--environment', 'e'], false), '');
  assert.deepEqual(calls[1].stdio, ['inherit', 'pipe', 'pipe'], 'azd can still ask the person, and its streams are kept');
  assert.deepEqual(written, [['stdout', 'Deploying...\n'], ['stderr', 'a warning\n']], 'and written out when azd has ended');
  written.length = 0;
  assert.throws(() => run(['deploy', 'a', '--environment', 'e'], false), (error) => isNotConsistent(error.message) && /^azd deploy a --environment failed: WARNING: a warning only\n+Deploying\.\.\.\n.*409.*workspace identity changed/s.test(error.message));
  assert.deepEqual(written.map(([stream]) => stream), ['stdout', 'stderr'], 'a failure is shown too');
  assert.throws(() => run(['version']), /^Error: azd version failed: out$/);
  assert.throws(() => run(['version']), /^Error: azd version failed: ERROR: on the error stream$/);
  assert.throws(() => azdCommand({ azd: 'azd', cwd: '/x', env: {}, spawn: () => ({ error: new Error('spawn azd ENOENT') }) })(['version']), /ENOENT/);
});

test('publishing the agent is tried once more when it fails, but not when the project still holds an earlier one: that message is final', () => {
  const slept = [];
  let calls = 0;
  assert.equal(publishWithRetry(() => { calls += 1; if (calls === 1) throw new Error('credential'); return 'published'; }, { say: quiet, sleep: (ms) => slept.push(ms), waitMs: 7 }), 'published');
  assert.deepEqual(slept, [7]);
  assert.throws(() => publishWithRetry(() => { throw new Error('still failing'); }, { say: quiet, sleep: quiet }), /still failing/);
  slept.length = 0;
  calls = 0;
  assert.throws(() => publishWithRetry(() => { calls += 1; throw Object.assign(new Error('The Microsoft Foundry service still holds data of an earlier project'), { code: 'FOUNDRY_NOT_CONSISTENT' }); }, { say: quiet, sleep: (ms) => slept.push(ms) }), /still holds data/);
  assert.equal(calls, 1);
  assert.deepEqual(slept, []);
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

const projectNotFound = () => reply(404, { error: { code: 'NotFound', message: 'Project not found' } });
const noSubdomain = () => reply(404, { error: { code: 'ResourceNotFound', message: 'Subdomain does not map to a resource.' } });
const identityChanged = () => reply(409, { error: { code: 'conflict', message: 'The project workspace identity changed during version creation. Read the current agent and retry.' } });

test('a project that still holds an earlier one is asked again for about six minutes in all, whichever of the three answers it gives, and the endpoint flaps, so a 200 proves nothing (D-030)', async () => {
  const waits = [];
  const flapping = scripted(noSubdomain(), projectNotFound(), reply(200, { id: 'c' }), identityChanged(), reply(200, { id: 'c' }), reply(200, { status: 'completed' }));
  const answer = await ask(flapping, { wait: async (ms) => { waits.push(ms); } });
  assert.equal(answer.ok, true, 'it was answered in the end');
  assert.deepEqual(waits, [20_000, 20_000, 20_000], 'the conversation is asked for again after each of them, and the message after it');
  // Bounded: 18 waits, and then the answer is reported as what it is, with the last words of the service.
  for (const [answerOf, detail] of [[noSubdomain, 'HTTP 404 (Subdomain does not map to a resource.)'], [projectNotFound, 'HTTP 404 (Project not found)'], [identityChanged, 'HTTP 409 (The project workspace identity changed during version creation. Read the current agent and retry.)']]) {
    const slept = [];
    const never = await ask(scripted(...Array(40).fill(0).map(answerOf)), { wait: async (ms) => { slept.push(ms); } });
    assert.deepEqual(never, { ok: false, kind: 'stale', detail });
    assert.equal(slept.length, 18);
    assert.equal(slept.reduce((sum, ms) => sum + ms, 0), 6 * 60_000);
  }
  // The six minutes are the run's: what other calls already used is not there to wait with.
  const shared = { leftMs: 3 * 20_000 };
  const slept = [];
  assert.deepEqual(await ask(scripted(...Array(10).fill(0).map(projectNotFound)), { budget: shared, wait: async (ms) => { slept.push(ms); } }), { ok: false, kind: 'stale', detail: 'HTTP 404 (Project not found)' });
  assert.equal(slept.length, 3);
  assert.equal(shared.leftMs, 0);
  // And what a try takes counts as well as the wait: a try of 70 seconds and a wait of 20 make 90, four of them are 6 minutes.
  let clock = 0;
  const slow = [];
  const answers = scripted(...Array(10).fill(0).map(projectNotFound));
  const request = async (...parts) => { clock += 70_000; return answers.request(...parts); };
  assert.deepEqual(await ask({ request }, { now: () => clock, wait: async (ms) => { slow.push(ms); clock += ms; } }), { ok: false, kind: 'stale', detail: 'HTTP 404 (Project not found)' });
  assert.equal(slow.length, 4);
});

test('any other refusal keeps the shorter wait, and any other 409 is an answer: a 404 that is not one of the three is asked again five times, as before, and a 409 that is not one is reported at once', async () => {
  const shorter = [];
  const other = await ask(scripted(...Array(40).fill(0).map(() => reply(404, { error: { code: 'NotFound', message: 'Agent not found' } }))), { wait: async (ms) => { shorter.push(ms); } });
  assert.deepEqual(other, { ok: false, kind: 'refused', detail: 'HTTP 404' });
  assert.equal(shorter.length, 5, 'six tries, as before');
  const waits = [];
  assert.deepEqual(await ask(scripted(reply(200, { id: 'c' }), reply(409, { error: { code: 'conflict', message: 'The agent is busy with another request.' } })), { wait: async (ms) => { waits.push(ms); } }), { ok: false, kind: 'model', detail: 'The agent is busy with another request.' });
  assert.deepEqual(waits, []);
  // The words with another status, or in an answer that is not JSON, are not the three answers.
  assert.deepEqual(await ask(scripted(reply(400, { error: { message: 'Project not found' } })), { wait: async () => {} }), { ok: false, kind: 'model', detail: 'Project not found' });
  const odd = { status: 404, text: async () => '<html>Subdomain does not map to a resource.</html>' };
  const slept = [];
  const html = await ask({ request: async () => odd }, { wait: async (ms) => { slept.push(ms); }, budget: { leftMs: 20_000 } });
  assert.deepEqual(html, { ok: false, kind: 'stale', detail: 'HTTP 404 (<html>Subdomain does not map to a resource.</html>)' }, 'the words in a page are still those words');
  assert.equal(slept.length, 1);
});

test('a read that is answered by a project that still holds an earlier one is made again until the budget is spent, and its answer is given back whole; any other answer is given back at once', async () => {
  const waits = [];
  const said = [];
  const answers = [new Response(JSON.stringify({ error: { message: 'Subdomain does not map to a resource.' } }), { status: 404 }), new Response('{"error":{"message":"The project workspace identity changed during version creation."}}', { status: 409 }), new Response('{"name":"cu-planner-advisor"}', { status: 200 })];
  const answer = await waitUntilConsistent(async () => answers.shift(), { wait: async (ms) => { waits.push(ms); }, say: (line) => said.push(line) });
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { name: 'cu-planner-advisor' });
  assert.equal(await answer.text(), '{"name":"cu-planner-advisor"}', 'the body can be read twice');
  assert.deepEqual(waits, [20_000, 20_000]);
  assert.equal(said.length, 2);
  assert.match(said[0], /^ {2}waiting for the Foundry service: it answers 404 or 409 for a while/);
  waits.length = 0;
  for (const [status, body] of [[404, '{"error":{"message":"Agent not found"}}'], [409, '{"error":{"message":"The version already exists."}}'], [403, '{}'], [200, 'ok'], [500, 'boom'], [400, 'Project not found']]) {
    const once = await waitUntilConsistent(async () => new Response(body, { status }), { wait: async (ms) => { waits.push(ms); }, say: quiet });
    assert.equal(once.status, status);
  }
  assert.deepEqual(waits, [], 'none of those is waited for');
  const budget = { leftMs: 4 * 20_000 };
  const forever = await waitUntilConsistent(async () => new Response('{"error":{"message":"Project not found"}}', { status: 404 }), { wait: async (ms) => { waits.push(ms); }, say: quiet, budget });
  assert.equal(forever.status, 404, 'after the wait the answer is the one that came');
  assert.equal(waits.length, 4);
  assert.equal(budget.leftMs, 0);
  await assert.rejects(() => waitUntilConsistent(async () => { throw new Error('fetch failed'); }, { wait: async () => {}, say: quiet }), /fetch failed/, 'a call that fails is not hidden');
});
