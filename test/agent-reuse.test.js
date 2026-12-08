import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  AZD_EXTENSIONS, definitionDifferences, deployAgent, findSameSkillVersion, hashSkillFiles, readAgentDefinition, agentDir, renderAgentProject, skillRootOf, validateSkillPackage,
} from '../scripts/deploy-agents.mjs';

// ---------- what differs between the agent the project runs and the one a run would publish ----------
const AGENT = {
  kind: 'prompt', name: 'cu-planner-advisor', model: 'gpt-x', harness: { type: 'microsoft_copilot_preview' }, skills: ['skill-a', 'skill-b'],
  instructions: 'Be useful.\nAnswer briefly.\n',
  tools: [
    { type: 'function', name: 'run_forecast', description: 'Runs the forecast', parameters: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] } },
    { type: 'function', name: 'read_probe_costs', description: 'Reads costs', parameters: { type: 'object', properties: {} } },
    { type: 'microsoft_copilot_toolset_preview', defaultConfig: { enabled: false }, configs: [{ name: 'shell', enabled: false }] },
  ],
};
const rendered = (changes = {}) => renderAgentProject({ ...AGENT, ...changes }, { skillVersions: { 'skill-a': { version: '2' }, 'skill-b': { version: '5' } }, modelDeployment: 'gpt-x' }).definition;
const asPublished = (definition) => structuredClone(definition);

test('an agent that is what a run would publish has no difference, whatever the project adds, however it spells its keys and lists, and whatever its line ends', () => {
  const same = rendered();
  assert.deepEqual(definitionDifferences(asPublished(same), same), []);
  const decorated = asPublished(same);
  decorated.id = 'agent-1';
  decorated.metadata = { created: 'today' };
  decorated.harness.options = { x: 1 };
  decorated.tools[0].strict = false;
  decorated.tools[0].parameters.additionalProperties = false;
  assert.deepEqual(definitionDifferences(decorated, same), [], 'the project may add fields of its own');
  const spelled = asPublished(same);
  const toolset = spelled.tools.find((tool) => tool.type === 'microsoft_copilot_toolset_preview');
  toolset.default_config = toolset.defaultConfig;
  delete toolset.defaultConfig;
  spelled.tools.reverse();
  spelled.skills.reverse();
  assert.deepEqual(definitionDifferences(spelled, same), [], 'snake_case keys and another order of the tools and the Skills');
  const crlf = asPublished(same);
  crlf.instructions = `${same.instructions.replace(/\n/g, '\r\n')}   `;
  assert.deepEqual(definitionDifferences(crlf, same), [], 'line ends and trailing spaces are not content');
  const versions = asPublished(same);
  versions.skills = versions.skills.map((skill) => ({ ...skill, version: Number(skill.version) }));
  assert.deepEqual(definitionDifferences(versions, same), [], 'a version the project writes as a number is the same version');
});

test('each part of the agent that differs is named: the instructions, a Skill version, the model, the harness, a tool contract, a tool that is missing or added', () => {
  const same = rendered();
  const changed = (change) => { const copy = asPublished(same); change(copy); return definitionDifferences(copy, same); };
  assert.deepEqual(changed((copy) => { copy.instructions = 'Be useful.\nAnswer at length.\n'; }), ['instructions']);
  assert.deepEqual(changed((copy) => { copy.skills[0].version = '1'; }), ['skills']);
  assert.deepEqual(changed((copy) => { copy.skills.pop(); }), ['skills']);
  assert.deepEqual(changed((copy) => { copy.model = 'another'; }), ['model']);
  assert.deepEqual(changed((copy) => { copy.harness = { type: 'other' }; }), ['harness']);
  assert.deepEqual(changed((copy) => { copy.kind = 'workflow'; }), ['kind']);
  assert.deepEqual(changed((copy) => { copy.tools[0].description = 'Runs it differently'; }), ['tools']);
  assert.deepEqual(changed((copy) => { copy.tools[0].parameters.required = ['other']; }), ['tools']);
  assert.deepEqual(changed((copy) => { copy.tools = copy.tools.filter((tool) => tool.name !== 'read_probe_costs'); }), ['tools']);
  assert.deepEqual(changed((copy) => { copy.tools.push({ type: 'function', name: 'extra', description: 'x', parameters: {} }); }), ['tools']);
  assert.deepEqual(changed((copy) => { copy.tools.find((tool) => tool.configs).configs[0].enabled = true; }), ['tools']);
  assert.deepEqual(changed((copy) => { copy.instructions = 'x'; copy.model = 'y'; }), ['model', 'instructions']);
  assert.deepEqual(definitionDifferences(undefined, same), ['the published definition could not be read']);
  assert.deepEqual(definitionDifferences('nope', same), ['the published definition could not be read']);
});

// ---------- the files of a Skill, here and in the project ----------
const SKILL = (name, extra = '') => `---\nname: ${name}\ndescription: Does a thing when asked\n---\n# ${name}\n${extra}\n`;
function folderWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'cup-reuse-'));
  for (const [file, text] of Object.entries(files)) {
    const target = join(dir, file);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, text);
  }
  return dir;
}

test('the hash of the files is the hash that validating a Skill gives, so what the project holds can be compared with what is here', () => {
  const agent = readAgentDefinition();
  for (const name of agent.skills) assert.equal(hashSkillFiles(join(agentDir, 'skills', name)), validateSkillPackage(name, join(agentDir, 'skills', name)), name);
  const nested = folderWith({ 'SKILL.md': SKILL('a-skill'), 'references/one.md': '# one\n', 'references/deep/two.md': '# two\n', 'scripts/run.txt': 'x' });
  const copy = folderWith({ 'scripts/run.txt': 'x', 'references/deep/two.md': '# two\n', 'references/one.md': '# one\n', 'SKILL.md': SKILL('a-skill') });
  const other = folderWith({ 'SKILL.md': SKILL('a-skill'), 'references/one.md': '# one\n', 'references/deep/two.md': '# changed\n', 'scripts/run.txt': 'x' });
  try {
    assert.equal(hashSkillFiles(nested), validateSkillPackage('a-skill', nested));
    assert.equal(hashSkillFiles(nested), hashSkillFiles(copy), 'the order the files were written in does not matter');
    assert.notEqual(hashSkillFiles(nested), hashSkillFiles(other));
  } finally { for (const dir of [nested, copy, other]) rmSync(dir, { recursive: true, force: true }); }
});

test('the files of a downloaded Skill are found at the top of the folder or in the one folder that holds them', () => {
  const top = folderWith({ 'SKILL.md': SKILL('a-skill') });
  const inside = folderWith({ 'a-skill/SKILL.md': SKILL('a-skill'), 'a-skill/references/x.md': '# x\n' });
  const two = folderWith({ 'one/SKILL.md': SKILL('one'), 'two/SKILL.md': SKILL('two') });
  const none = folderWith({ 'readme.txt': 'no skill here' });
  try {
    assert.equal(skillRootOf(top), top);
    assert.equal(skillRootOf(inside), join(inside, 'a-skill'));
    assert.equal(skillRootOf(two), undefined, 'two candidates are not guessed between');
    assert.equal(skillRootOf(none), undefined);
    assert.equal(hashSkillFiles(skillRootOf(inside)), hashSkillFiles(folderWith({ 'SKILL.md': SKILL('a-skill'), 'references/x.md': '# x\n' })));
  } finally { for (const dir of [top, inside, two, none]) rmSync(dir, { recursive: true, force: true }); }
});

test('the version of a Skill that holds the files is the first candidate whose download has them, and a download that fails or holds other files is passed over', () => {
  const mine = folderWith({ 'SKILL.md': SKILL('a-skill') });
  const older = folderWith({ 'SKILL.md': SKILL('a-skill', 'older') });
  const same = folderWith({ 'SKILL.md': SKILL('a-skill') });
  try {
    const hash = hashSkillFiles(mine);
    const asked = [];
    const folders = { 4: older, 3: undefined, 2: same };
    const download = (version) => { asked.push(version); if (version === '9') throw new Error('azd failed'); return folders[version]; };
    assert.equal(findSameSkillVersion({ hash, candidates: ['9', '4', '3', '2', '1'], download }), '2');
    assert.deepEqual(asked, ['9', '4', '3', '2'], 'asked in order, and no further than the first match');
    assert.equal(findSameSkillVersion({ hash, candidates: ['4'], download }), undefined);
    assert.equal(findSameSkillVersion({ hash, candidates: [], download }), undefined);
    assert.equal(findSameSkillVersion({ hash, candidates: [2], download }), '2', 'a version given as a number is a version');
  } finally { for (const dir of [mine, older, same]) rmSync(dir, { recursive: true, force: true }); }
});

// ---------- a whole run, with azd replaced ----------
// A project folder with the agent, its two Skills and the state of a deployment, and an azd that keeps the project's Skills and agent in memory.
function project({ native, skills, agent, instructions = AGENT.instructions } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cup-agents-'));
  const definition = { ...AGENT, instructions };
  mkdirSync(join(root, 'agent'), { recursive: true });
  writeFileSync(join(root, 'agent', 'agent.json'), JSON.stringify(definition));
  for (const name of AGENT.skills) {
    mkdirSync(join(root, 'agent', 'skills', name), { recursive: true });
    writeFileSync(join(root, 'agent', 'skills', name, 'SKILL.md'), SKILL(name));
  }
  mkdirSync(join(root, 'infra', '.deployment', 'reuse'), { recursive: true });
  const state = {
    azure: {
      projectEndpoint: 'https://aif-reuse-x1.services.ai.azure.com/api/projects/proj-reuse', accountName: 'aif-reuse-x1', projectResourceId: '/subscriptions/s/resourceGroups/rg-reuse-foundry/providers/Microsoft.CognitiveServices/accounts/aif-reuse-x1/projects/proj-reuse',
      modelDeploymentName: 'gpt-x', subscription: 'sub-1', tenantId: 'tenant-1',
    },
    ...(native ? { native } : {}),
  };
  writeFileSync(join(root, 'infra', '.deployment', 'reuse', 'state.json'), JSON.stringify(state));
  // What the project holds. A Skill: its versions, each with its files; the agent: its versions, each with its definition.
  const cloud = {
    skills: structuredClone(skills ?? { 'skill-a': { default: '2', latest: '2', versions: { 2: { 'SKILL.md': SKILL('skill-a') } } }, 'skill-b': { default: '5', latest: '5', versions: { 5: { 'SKILL.md': SKILL('skill-b') } } } }),
    agent: agent ?? undefined,
    calls: [],
  };
  const azd = (args) => {
    cloud.calls.push(args.join(' '));
    const [a, b, c, d] = args;
    const option = (name) => args[args.indexOf(name) + 1];
    if (a === 'version') return 'azd version 1.40.1 (commit abc)';
    if (a === 'extension' && b === 'list') return AZD_EXTENSIONS.join('\n');
    if (a === 'ai' && b === 'skill' && c === 'list') return JSON.stringify(Object.entries(cloud.skills).map(([name, entry]) => ({ name, default_version: entry.default, latest_version: entry.latest })));
    if (a === 'ai' && b === 'skill' && c === 'download') {
      const files = cloud.skills[d]?.versions[option('--version')];
      if (!files) throw new Error(`azd ai skill download failed: no such version ${option('--version')}`);
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(join(option('--output-dir'), file, '..'), { recursive: true });
        writeFileSync(join(option('--output-dir'), file), text);
      }
      return JSON.stringify({ skill: d, version: option('--version'), outputDir: option('--output-dir'), files: Object.keys(files) });
    }
    if (a === 'ai' && b === 'skill' && (c === 'update' || c === 'create')) {
      const entry = (cloud.skills[d] ??= { default: '0', latest: '0', versions: {} });
      const version = String(Number(entry.latest) + 1);
      entry.latest = version;
      entry.default = version;
      entry.versions[version] = { 'SKILL.md': readFileSync(join(option('--file'), 'SKILL.md'), 'utf8') };
      return JSON.stringify({ name: d, version });
    }
    if (a === 'ai' && b === 'agent' && c === 'show') {
      if (!cloud.agent) throw new Error('azd ai agent show failed: not found');
      return JSON.stringify({ versions: { latest: { version: cloud.agent.version, definition: cloud.agent.definition } } });
    }
    if (a === 'deploy') {
      cloud.agent = { version: String(Number(cloud.agent?.version ?? 0) + 1), definition: JSON.parse(readFileSync(join(root, 'agent', '.deploy', 'agents', `${AGENT.name}.json`), 'utf8')) };
      return '';
    }
    return '';
  };
  return { root, cloud, azd, state: () => JSON.parse(readFileSync(join(root, 'infra', '.deployment', 'reuse', 'state.json'), 'utf8')), done: () => rmSync(root, { recursive: true, force: true }) };
}

async function run(setup, args = [], { answers = async () => ({ ok: true, seconds: 1 }), command = setup.azd, ...deps } = {}) {
  const lines = [];
  const log = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  const previous = process.env.AZD_CONFIG_DIR;
  delete process.env.AZD_CONFIG_DIR;
  try {
    await deployAgent(['--environment', 'reuse', ...args], { answers, command, root: setup.root, activeTenant: () => 'tenant-1', ...deps });
  } finally {
    console.log = log;
    if (previous !== undefined) process.env.AZD_CONFIG_DIR = previous;
  }
  return lines.join('\n');
}
const callsTo = (setup, what) => setup.cloud.calls.filter((call) => call.startsWith(what));
// The agent as the project would hold it after a publication of this definition, with the Skills at versions 2 and 5.
const holding = (version, change = (definition) => definition) => ({ version, definition: change(rendered()) });

test('a run in a new session that finds the project holding the same Skills and the same agent registers nothing and publishes nothing (D-020)', async () => {
  const setup = project({ agent: holding('7') });
  try {
    const output = await run(setup);
    assert.deepEqual(callsTo(setup, 'ai skill update'), [], 'no Skill is registered again');
    assert.deepEqual(callsTo(setup, 'ai skill create'), []);
    assert.deepEqual(callsTo(setup, 'deploy'), [], 'and the agent is not published again');
    assert.match(output, /Skill skill-a: version 2 already holds these files, not registered again\./);
    assert.match(output, /Skill skill-b: version 5 already holds these files, not registered again\./);
    assert.match(output, /cu-planner-advisor: unchanged \(version 7\), not published again\./);
    assert.equal(setup.cloud.agent.version, '7');
    const native = setup.state().native;
    assert.deepEqual(Object.fromEntries(Object.entries(native.skills).map(([name, entry]) => [name, entry.version])), { 'skill-a': '2', 'skill-b': '5' });
    assert.equal(native.agent.version, '7', 'what is learned is recorded, so the next run needs no download');
    assert.match(output, /The Skills and the advisor agent are deployed\./);
    assert.equal(existsSync(join(setup.root, 'infra', '.deployment', 'azd', 'skill-check')), false, 'the downloaded files are not left behind');

    // Run again: the record now says it, and nothing is downloaded.
    setup.cloud.calls.length = 0;
    const again = await run(setup);
    assert.deepEqual(callsTo(setup, 'ai skill download'), []);
    assert.match(again, /cu-planner-advisor: unchanged \(version 7\)/);
  } finally { setup.done(); }
});

test('a Skill that the agent pins is looked at first, and a Skill that the project no longer holds in that form is registered as a new version', async () => {
  // The agent pins version 2 of skill-a; the default has moved to 3, which holds other files: 2 is the one that has these files.
  const setup = project({
    skills: {
      'skill-a': { default: '3', latest: '3', versions: { 2: { 'SKILL.md': SKILL('skill-a') }, 3: { 'SKILL.md': SKILL('skill-a', 'edited in the portal') } } },
      'skill-b': { default: '5', latest: '5', versions: { 5: { 'SKILL.md': SKILL('skill-b', 'edited in the portal') } } },
    },
    agent: holding('7'),
  });
  try {
    const output = await run(setup);
    assert.match(output, /Skill skill-a: version 2 already holds these files/, 'the pinned version has them');
    assert.deepEqual(callsTo(setup, 'ai skill update').map((call) => call.split(' ')[3]), ['skill-b'], 'only the Skill whose files nobody holds is registered');
    assert.match(output, /Skill skill-b: version 6/);
    assert.deepEqual(callsTo(setup, 'deploy').length, 1, 'and that changes the agent, which is published once');
    assert.match(output, /cu-planner-advisor: what the project runs is not what this run would publish \(has incorrect Skill references\), so a new version is published\./);
    assert.deepEqual(setup.cloud.agent.definition.skills, [{ name: 'skill-a', version: '2' }, { name: 'skill-b', version: '6' }]);
  } finally { setup.done(); }
});

test('an agent whose content changed is published again, and so is one that is published with --republish', async () => {
  const changed = project({ agent: holding('7', (definition) => ({ ...definition, instructions: 'Be useful.\nAnswer at length.\n' })) });
  try {
    const output = await run(changed);
    assert.equal(callsTo(changed, 'deploy').length, 1);
    assert.match(output, /differs in instructions, so a new version is published\./);
    assert.equal(changed.cloud.agent.version, '8');
    assert.deepEqual(callsTo(changed, 'ai skill update'), [], 'the Skills were the same');
  } finally { changed.done(); }
  const same = project({ agent: holding('7') });
  try {
    const output = await run(same, ['--republish']);
    assert.equal(callsTo(same, 'deploy').length, 1, '--republish publishes what is already there');
    assert.doesNotMatch(output, /unchanged/);
    assert.deepEqual(callsTo(same, 'ai agent show').length, 1, 'only to check what was published afterwards');
  } finally { same.done(); }
  const missing = project({});
  try {
    const output = await run(missing);
    assert.equal(callsTo(missing, 'deploy').length, 1, 'an agent the project does not have is published');
    assert.match(output, /Deploying cu-planner-advisor/);
  } finally { missing.done(); }
});

test('a download that fails is not an error: the Skill is registered as it was before', async () => {
  const setup = project({ skills: { 'skill-a': { default: '2', latest: '2', versions: {} }, 'skill-b': { default: '5', latest: '5', versions: {} } }, agent: holding('7') });
  try {
    const output = await run(setup);
    assert.deepEqual(callsTo(setup, 'ai skill update').map((call) => call.split(' ')[3]), ['skill-a', 'skill-b']);
    assert.match(output, /Skill skill-a: version 3/);
    assert.equal(callsTo(setup, 'deploy').length, 1);
  } finally { setup.done(); }
});

test('a run that remembers what it published does not ask the project for the files, and compares only the structure, as before', async () => {
  const setup = project({ agent: holding('7') });
  try {
    const first = await run(setup);
    assert.match(first, /unchanged/);
    setup.cloud.calls.length = 0;
    const second = await run(setup);
    assert.deepEqual(callsTo(setup, 'ai skill download'), [], 'the record of this machine says the Skills are registered');
    assert.match(second, /unchanged \(version 7\)/);
    assert.deepEqual(readdirSync(join(setup.root, 'agent', '.deploy', 'agents')), ['cu-planner-advisor.json'], 'the agent is rendered where azd looks for it');
  } finally { setup.done(); }
});

test('--render-only asks the project for nothing, and renders with the Skill versions a run recorded', async () => {
  const setup = project({ agent: holding('7') });
  try {
    await run(setup);
    setup.cloud.calls.length = 0;
    rmSync(join(setup.root, 'agent', '.deploy', 'agents'), { recursive: true, force: true });
    const output = await run(setup, ['--render-only']);
    assert.deepEqual(setup.cloud.calls, [], 'no azd call at all');
    assert.match(output, /The agent project was rendered without cloud writes\./);
    assert.deepEqual(JSON.parse(readFileSync(join(setup.root, 'agent', '.deploy', 'agents', 'cu-planner-advisor.json'), 'utf8')).skills, [{ name: 'skill-a', version: '2' }, { name: 'skill-b', version: '5' }]);
  } finally { setup.done(); }
  const fresh = project({});
  try {
    await assert.rejects(() => run(fresh, ['--render-only']), /no resolved immutable version/, 'with no Skill registered there is nothing to pin');
  } finally { fresh.done(); }
});

// ---------- a project that still holds an earlier one of the same name: the Foundry service answers on and off 404 or 409 (D-030) ----------
const STALE = {
  project: 'azd ai skill update failed: ERROR: POST https://aif-reuse-x1.services.ai.azure.com/api/projects/proj-reuse/skills/skill-a/versions  RESPONSE 404: 404 Not Found  ERROR CODE: NotFound  {"error":{"code":"NotFound","message":"Project not found"}}',
  subdomain: 'azd ai skill list failed: ERROR: GET https://aif-reuse-x1.services.ai.azure.com/api/projects/proj-reuse/skills  RESPONSE 404: 404 Not Found  ERROR CODE: ResourceNotFound  {"error":{"code":"ResourceNotFound","message":"Subdomain does not map to a resource."}}',
  identity: 'azd deploy cu-planner-advisor failed: ERROR: POST https://aif-reuse-x1.services.ai.azure.com/api/projects/proj-reuse/agents/cu-planner-advisor/versions  RESPONSE 409: 409 Conflict  ERROR CODE: conflict  {"error":{"code":"conflict","message":"The project workspace identity changed during version creation. Read the current agent and retry."}}',
  skill: 'azd ai skill create failed: ERROR: POST https://aif-reuse-x1.services.ai.azure.com/api/projects/proj-reuse/skills  RESPONSE 404: 404 Not Found  ERROR CODE: NotFound  {"error":{"code":"NotFound","message":"Skill not found"}}',
  version: 'azd deploy cu-planner-advisor failed: ERROR: POST .../agents/cu-planner-advisor/versions  RESPONSE 409: 409 Conflict  ERROR CODE: conflict  {"error":{"code":"conflict","message":"The version already exists."}}',
};
const ABOUT = 'The Microsoft Foundry service still holds data of an earlier project with this name (environment "reuse", account aif-reuse-x1, project proj-reuse): it answers 404/409 for a while after a project is deleted and created again. '
  + 'Use another --environment name (for example reuse2) for the new deployment, or try again later (it was still there after 8 hours in one measurement). Nothing was deleted.';
// The same azd that fails the first calls of a kind of command with the answers given (the key is the first three words of the command), and then answers as before.
function flapping(setup, failures) {
  const queues = Object.fromEntries(Object.entries(failures).map(([key, answers]) => [key, [...answers]]));
  const refused = [];
  const command = (args, ...rest) => {
    const key = args.slice(0, 3).join(' ');
    if (queues[key]?.length) { refused.push(key); throw new Error(queues[key].shift()); }
    return setup.azd(args, ...rest);
  };
  return { command, refused };
}
const sleeping = () => { const slept = []; return { slept, sleep: (ms) => slept.push(ms) }; };
// What the message that ends the wait quotes of an answer: its last 300 characters, on one line.
const lastWords = (text) => { const line = text.replace(/\s+/g, ' ').trim(); return line.length > 300 ? `...${line.slice(-297)}` : line; };
const WAITING = /waiting for the Foundry service: it answers 404 or 409 for a while when a project of the same name was deleted and created again \(this can take a few minutes\)\.\.\./g;

test('every Foundry call of a run waits while the project holds an earlier one, whatever answered before: the list, the agent, each Skill, the publication', async () => {
  const setup = project({ skills: {}, agent: undefined });
  try {
    const { command, refused } = flapping(setup, {
      'ai skill list': [STALE.subdomain, STALE.project],
      'ai agent show': [STALE.subdomain],
      'ai skill create': [STALE.project, STALE.identity.replace('azd deploy cu-planner-advisor', 'azd ai skill create')],
      'deploy cu-planner-advisor --environment': [STALE.identity],
    });
    const { slept, sleep } = sleeping();
    const output = await run(setup, [], { command, sleep });
    assert.deepEqual(refused, ['ai skill list', 'ai skill list', 'ai agent show', 'ai skill create', 'ai skill create', 'deploy cu-planner-advisor --environment']);
    assert.deepEqual(slept, Array(6).fill(20_000), 'a wait after each of those answers, and none otherwise');
    assert.equal(output.match(WAITING).length, 6, 'each wait says what it waits for');
    assert.deepEqual(Object.keys(setup.state().native.skills).sort(), ['skill-a', 'skill-b'], 'both Skills were registered in the end');
    assert.equal(setup.cloud.agent.version, '1', 'and the agent was published once, although the publication was refused once');
    assert.match(output, /The Skills and the advisor agent are deployed\./);
  } finally { setup.done(); }
});

test('a resumed run waits too: the Azure step writes the Foundry account again, so the first calls of every run are waited for, and a flap of the agent read does not make it publish again', async () => {
  const setup = project({ agent: holding('7') });
  try {
    await run(setup);
    setup.cloud.calls.length = 0;
    const { command, refused } = flapping(setup, { 'ai skill list': [STALE.subdomain, STALE.subdomain], 'ai agent show': [STALE.subdomain, STALE.project] });
    const { slept, sleep } = sleeping();
    const output = await run(setup, [], { command, sleep });
    assert.deepEqual(refused, ['ai skill list', 'ai skill list', 'ai agent show', 'ai agent show']);
    assert.deepEqual(slept, Array(4).fill(20_000));
    assert.match(output, /cu-planner-advisor: unchanged \(version 7\), not published again\./);
    assert.deepEqual(callsTo(setup, 'deploy'), [], 'the agent that the project runs was read in the end, so it is not published again');
  } finally { setup.done(); }
});

test('a download of a Skill version waits for a project that holds an earlier one, and a version that is not there is still not an error', async () => {
  const setup = project({ agent: holding('7') });
  try {
    const { command, refused } = flapping(setup, { 'ai skill download': [STALE.subdomain, STALE.project] });
    const { slept, sleep } = sleeping();
    const output = await run(setup, [], { command, sleep });
    assert.deepEqual(refused, ['ai skill download', 'ai skill download']);
    assert.deepEqual(slept, [20_000, 20_000]);
    assert.match(output, /Skill skill-a: version 2 already holds these files, not registered again\./);
  } finally { setup.done(); }
});

test('every other 404 and 409 stops the run at once, and so does a hiccup of a write, which may have been done; a hiccup of a read is repeated', async () => {
  for (const [what, key, message] of [['a Skill that is not found', 'ai skill create', STALE.skill], ['a version that exists', 'ai skill create', STALE.version.replace('azd deploy cu-planner-advisor', 'azd ai skill create')]]) {
    const other = project({ skills: {}, agent: undefined });
    try {
      const { command } = flapping(other, { [key]: [message] });
      const { slept, sleep } = sleeping();
      await assert.rejects(() => run(other, [], { command, sleep }), (error) => error.message === message, what);
      assert.deepEqual(slept, [], `${what} is not waited for`);
    } finally { other.done(); }
  }
  const publication = project({ skills: {}, agent: undefined });
  try {
    const { command } = flapping(publication, { 'deploy cu-planner-advisor --environment': [STALE.version, STALE.version] });
    const { slept, sleep } = sleeping();
    await assert.rejects(() => run(publication, [], { command, sleep }), (error) => error.message === STALE.version);
    assert.deepEqual(slept, [15_000], 'a publication that failed for another reason is tried once more, as before');
  } finally { publication.done(); }
  const write = project({ skills: {}, agent: undefined });
  try {
    const { command } = flapping(write, { 'ai skill create': ['azd ai skill create failed: connect ECONNRESET'] });
    const { slept, sleep } = sleeping();
    await assert.rejects(() => run(write, [], { command, sleep }), /ECONNRESET/);
    assert.deepEqual(slept, [], 'the registration may have been made: it is not made again blindly');
  } finally { write.done(); }
  const read = project({ agent: holding('7') });
  try {
    const { command } = flapping(read, { 'ai skill list': ['azd ai skill list failed: connect ECONNRESET'] });
    const { slept, sleep } = sleeping();
    await run(read, [], { command, sleep });
    assert.deepEqual(slept, [15_000], 'a read is repeated after a hiccup');
  } finally { read.done(); }
});

test('the message that ends the wait is not taken for an answer: an agent read or a download that uses up the budget stops the run, instead of reading "no agent" or "no such version" from an endpoint that flaps', async () => {
  const read = project({ agent: holding('7') });
  try {
    const { command } = flapping(read, { 'ai agent show': Array(40).fill(STALE.subdomain) });
    const { slept, sleep } = sleeping();
    await assert.rejects(() => run(read, [], { command, sleep }), (error) => error.code === 'FOUNDRY_NOT_CONSISTENT');
    assert.equal(slept.length, 18);
    assert.deepEqual(callsTo(read, 'deploy'), [], 'nothing was published');
    assert.deepEqual([...callsTo(read, 'ai skill update'), ...callsTo(read, 'ai skill create')], [], 'and no Skill was registered');
  } finally { read.done(); }
  const download = project({ agent: holding('7') });
  try {
    const { command } = flapping(download, { 'ai skill download': Array(40).fill(STALE.project) });
    const { slept, sleep } = sleeping();
    await assert.rejects(() => run(download, [], { command, sleep }), (error) => error.code === 'FOUNDRY_NOT_CONSISTENT');
    assert.equal(slept.length, 18);
    assert.deepEqual([...callsTo(download, 'ai skill update'), ...callsTo(download, 'ai skill create'), ...callsTo(download, 'deploy')], []);
  } finally { download.done(); }
});

test('a refusal at the publication is not waited for at length, as before the wait for a project that holds an earlier one: the publication is tried once more after 15 seconds, and then reported', async () => {
  const setup = project({ skills: {}, agent: undefined });
  try {
    const { command, refused } = flapping(setup, { 'deploy cu-planner-advisor --environment': Array(60).fill('azd deploy cu-planner-advisor failed: ERROR: RESPONSE 403: 403 Forbidden') });
    const { slept, sleep } = sleeping();
    await assert.rejects(() => run(setup, [], { command, sleep }), /403 Forbidden/);
    assert.equal(refused.length, 2);
    assert.deepEqual(slept, [15_000]);
  } finally { setup.done(); }
});

test('when the project keeps holding an earlier one the run waits about six minutes in all, whatever call it is in, and then stops with one message that says which deployment it is and what to do', async () => {
  const setup = project({ skills: {}, agent: undefined });
  try {
    const { command, refused } = flapping(setup, { 'ai skill list': Array(40).fill(STALE.subdomain) });
    const { slept, sleep } = sleeping();
    await assert.rejects(() => run(setup, [], { command, sleep }), (error) => {
      assert.equal(error.code, 'FOUNDRY_NOT_CONSISTENT');
      assert.equal(error.message, `${ABOUT}\nThe last answer of the service: ${lastWords(STALE.subdomain)}`);
      return true;
    });
    assert.equal(slept.length, 18);
    assert.equal(slept.reduce((sum, ms) => sum + ms, 0), 6 * 60_000);
    assert.equal(refused.length, 19);
    assert.deepEqual(callsTo(setup, 'ai skill create'), [], 'nothing was registered, and nothing was deleted');
  } finally { setup.done(); }
});

test('the six minutes are the run\'s, not each call\'s: what the list waited for is not there for the Skills, and a publication that is refused with the 409 is not tried again', async () => {
  const setup = project({ skills: {}, agent: undefined });
  try {
    const { command, refused } = flapping(setup, {
      'ai skill list': Array(10).fill(STALE.subdomain),
      'ai skill create': Array(40).fill(STALE.project.replace('azd ai skill update', 'azd ai skill create')),
    });
    const { slept, sleep } = sleeping();
    await assert.rejects(() => run(setup, [], { command, sleep }), (error) => error.code === 'FOUNDRY_NOT_CONSISTENT');
    assert.equal(slept.length, 18, 'ten waits for the list and eight for the first Skill, not ten and eighteen');
    assert.equal(refused.filter((key) => key === 'ai skill create').length, 9);
  } finally { setup.done(); }
  const publication = project({ skills: {}, agent: undefined });
  try {
    const { command, refused } = flapping(publication, { 'deploy cu-planner-advisor --environment': Array(40).fill(STALE.identity) });
    const { slept, sleep } = sleeping();
    await assert.rejects(() => run(publication, [], { command, sleep }), (error) => error.code === 'FOUNDRY_NOT_CONSISTENT' && error.message.endsWith(lastWords(STALE.identity)));
    assert.equal(slept.length, 18);
    assert.equal(refused.length, 19, 'the publication was not tried a second time after the message that ends the wait: waiting again would only wait again');
  } finally { publication.done(); }
});

test('a project that does not answer the message after the publication, with the words of the three answers, ends the run with the same message; an agent that cannot run its model still has its own', async () => {
  const setup = project({ skills: {}, agent: undefined });
  try {
    const received = [];
    await assert.rejects(() => run(setup, [], { answers: async ({ budget }) => { received.push(budget); return { ok: false, kind: 'stale', detail: 'HTTP 409 (The project workspace identity changed during version creation.)' }; } }), (error) => {
      assert.equal(error.code, 'FOUNDRY_NOT_CONSISTENT');
      assert.ok(error.message.startsWith(ABOUT));
      assert.ok(error.message.endsWith('\nThe last answer of the service: HTTP 409 (The project workspace identity changed during version creation.)'));
      return true;
    });
    assert.equal(received.length, 1);
    assert.equal(received[0].leftMs, 6 * 60_000, 'the check is given the budget of the run, which nothing had used');
  } finally { setup.done(); }
  const model = project({ skills: {}, agent: undefined });
  try {
    await assert.rejects(() => run(model, [], { answers: async () => ({ ok: false, kind: 'model', detail: 'unsupported' }) }), /could not run it on the model deployment "gpt-x": unsupported/);
  } finally { model.done(); }
  const unreachable = project({ skills: {}, agent: undefined });
  try {
    const output = await run(unreachable, [], { answers: async () => ({ ok: false, kind: 'refused', detail: 'HTTP 403' }) });
    assert.match(output, /\[warn\] cu-planner-advisor is published, but a message to it could not be sent now \(HTTP 403\)/);
  } finally { unreachable.done(); }
});
