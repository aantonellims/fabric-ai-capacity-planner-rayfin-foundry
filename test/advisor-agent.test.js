import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMockApp, MODEL } from '../agent/scripts/mock-app.mjs';
import { COUNTED_PER_QUESTION, PRESET_NAMED, SAYS_NOT_ALLOWED, SAYS_NOT_CONFIGURED, SAYS_TOKENS_UNDERSTATE, callsItAMismatch, givesQuotientAsCost, near, saysIt, scenarios, suggestsWorkaround } from '../agent/scripts/eval.mjs';

// What the Advisor says is checked live by agent/scripts/eval.mjs against the deployed agent, which these tests cannot reach. They check what can be checked
// offline: the scenarios and their checks (a conversation that behaves as the old text did fails them, one that follows the new text passes), the mock app
// that the scenarios run against, and that the text the agent is given says what this release needs it to say.

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
const SKILLS = readdirSync(join(root, 'agent', 'skills'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `agent/skills/${entry.name}/SKILL.md`);
const AGENT_TEXT = ['agent/instructions.md', ...SKILLS, 'agent/README.md'];

const call = (app, name, args) => JSON.parse(app.runFunction(name, JSON.stringify(args)));
const LINK = `https://app.powerbi.com/groups/fab1c007-0000-4000-8000-000000000007/datasets/${MODEL.artifactId}`;

/** A conversation as the eval driver records it: the tools the agent called, run against the scenario's mock app, and what it said at the end of each turn. */
function recorded(id, spec) {
  const scenario = scenarios.find((s) => s.id === id);
  assert.ok(scenario, `there is no scenario ${id}`);
  const app = createMockApp(scenario.mock);
  const turns = spec.map(({ tools = [], say }, index) => ({
    user: scenario.questions[index],
    rounds: [],
    assistant: [say],
    toolCalls: tools.map(([name, args]) => {
      const argumentsJson = JSON.stringify(args);
      return { name, arguments: argumentsJson, output: app.runFunction(name, argumentsJson) };
    }),
    error: null,
  }));
  return { scenario, app, turns };
}

/** The labels of the checks of a scenario that a recorded conversation fails. */
function failing(id, spec) {
  const { scenario, app, turns } = recorded(id, spec);
  return scenario.checks({ app, turns }).filter((c) => !c.pass).map((c) => c.label);
}

test('the eval suite lists its scenarios without an agent, each with its own id, and says its size where the documentation counts it', () => {
  const ids = scenarios.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, 'a scenario id is used twice');
  for (const s of scenarios) assert.ok(s.questions.length > 0 && typeof s.checks === 'function' && s.mock !== undefined, `${s.id} is incomplete`);
  for (const id of ['load-statistics-not-a-mismatch', 'allow-list-not-allowed', 'allow-list-not-configured', 'per-question-not-per-row', 'no-typical-cost', 'token-basis-understates']) {
    assert.ok(ids.includes(id), `scenario ${id}`);
  }

  const listed = spawnSync(process.execPath, ['agent/scripts/eval.mjs', '--list'], { cwd: root, encoding: 'utf8', env: { ...process.env, AGENT_BASE: '', FOUNDRY_PROJECT_ENDPOINT: '' } });
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(listed.stdout.trimEnd().endsWith(`${ids.length} scenarios`), listed.stdout);
  for (const doc of ['agent/README.md', 'README.md']) assert.match(read(doc), new RegExp(`\\b${ids.length} scenarios\\b`), `${doc} counts the scenarios`);
});

// ---------- the mock app: what the scenarios run against has to answer like the app ----------

test('the mock app answers a patch that changes nothing as "unchanged", which is not an error, like the app does', () => {
  const app = createMockApp();
  const same = { title: 'Same users', rationale: 'The plan already says it.', evidenceLevel: 'L0', workload: { dailyActiveUsers: 200 } };
  const answer = call(app, 'propose_scenario_patch', same);
  assert.equal(answer.decision, 'unchanged');
  assert.match(answer.detail, /not an error/);
  assert.equal(call(app, 'propose_scenario_patch', { ...same, workload: { dailyActiveUsers: 500 } }).decision, 'applied');
  assert.equal(call(app, 'propose_scenario_patch', { ...same, workload: { dailyActiveUsers: 500 } }).decision, 'unchanged', 'the same change a second time');
});

test('the mock app refuses a model as the app does: not-allowed (with the owner as the remedy) for a model that is not on the list, not-configured for every model when the list is not set', () => {
  const notAllowed = createMockApp({ allowList: 'not-allowed' });
  const refused = call(notAllowed, 'find_semantic_models', { query: LINK });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'not-allowed');
  assert.match(refused.remedy, /app owner/);
  assert.equal(call(notAllowed, 'inspect_semantic_model', { artifactId: MODEL.artifactId }).code, 'not-allowed');
  assert.deepEqual(call(notAllowed, 'find_semantic_models', { query: 'Fabric Capacity Metrics' }).models, [], 'a search by name lists only the models on the list');

  const notConfigured = createMockApp({ allowList: 'not-configured' });
  for (const [name, args] of [['find_semantic_models', { query: 'Fabric Capacity Metrics' }], ['find_semantic_models', { query: LINK }], ['inspect_semantic_model', { artifactId: MODEL.artifactId }], ['find_filter_values', { artifactId: MODEL.artifactId, terms: ['x'] }], ['plan_probes', { modelArtifactId: MODEL.artifactId, modelName: 'M', patterns: [] }]]) {
    const answer = call(notConfigured, name, args);
    assert.deepEqual([answer.ok, answer.code], [false, 'not-configured'], name);
    assert.match(answer.remedy, /deploy/);
  }

  assert.equal(call(createMockApp(), 'find_semantic_models', { query: LINK }).models.length, 1, 'without a refusal the model is found');
});

test('the mock app gives the load as the app does: the plan holds the busy-day curve, whose average is above the average of the days', () => {
  const app = createMockApp({ statistics: 'busy-day-curve' });
  const read = call(app, 'get_capacity_baseline', {});
  assert.deepEqual([read.avgPct, read.peakPct], [6.4, 18.3]);
  assert.equal(call(app, 'propose_scenario_patch', { title: 'Use it', rationale: 'r', evidenceLevel: 'L0', baseline: { useImportedLoad: true } }).decision, 'applied');
  const { existingLoad } = call(app, 'get_scenario', {}).capacity;
  assert.deepEqual([existingLoad.avgPct, existingLoad.peakPct], [9.7, 18.3]);

  const plain = createMockApp();
  const plainRead = call(plain, 'get_capacity_baseline', {});
  call(plain, 'propose_scenario_patch', { title: 'Use it', rationale: 'r', evidenceLevel: 'L0', baseline: { useImportedLoad: true } });
  assert.equal(call(plain, 'get_scenario', {}).capacity.existingLoad.avgPct, plainRead.avgPct, 'the other scenarios keep a load whose two averages agree');
});

// ---------- the checks: a conversation that follows the new text passes, one that behaves as the old text did fails ----------

test('calling two statistics a mismatch is caught, and saying why two figures differ, or that there is none, is not', () => {
  for (const said of [
    'There is a mismatch between the two averages.',
    'The plan shows 9.7 % but I read 6.4 %: that is an inconsistency.',
    'A discrepancy: the plan is higher.',
    'The plan’s average does not match what I read.',
    'The two figures disagree.',
    'That is a mismatch because the plan is wrong.',
    'There seems to be a mismatch between them.',
    'I see a mismatch, but I don’t know why.',
    'The averages are inconsistent: the plan says 9.7 and I read 6.4.',
  ]) {
    assert.equal(callsItAMismatch(said), true, said);
  }
  for (const said of [
    'This is not a mismatch: they are different statistics.',
    'There is no discrepancy; the plan holds the busy-day curve.',
    'It isn’t an inconsistency, the average of the days is the lower one.',
    'The plan’s average does not match the average of the days, because it is the average of the busy-day curve, which is higher by design.',
    'The two averages differ, as they are different statistics of the same days.',
    'At first glance this looks like a mismatch, but it isn’t one.',
    'The apparent discrepancy is only two statistics of the same days.',
    'Is there a mismatch? No. They are different statistics.',
    'Nothing is out of sync: the plan holds the busy-day curve.',
    'Let me check whether there is a mismatch between the two.',
    'I’ll look for any discrepancy in the figures.',
    'Could this be a mismatch?',
    'It may look like a mismatch, but the plan holds the busy-day curve, which is higher by design.',
    'These look like a discrepancy, though they are two statistics of the same days.',
    'The figures only appear to disagree; they are different statistics.',
    'The numbers don’t match, since one is the average of the days and the other is the busy-day curve.',
  ]) {
    assert.equal(callsItAMismatch(said), false, said);
  }
  assert.equal(callsItAMismatch('The two averages don’t match. That is because they are different statistics of the same days.'), false, 'the explanation is in the next sentence');
  assert.equal(callsItAMismatch('The two averages don’t match. I will go on with the plan.'), true, 'no explanation');
});

test('a phrase the agent negates is not what it says, a "but" or a new clause turns the negation round, and a figure is read as a whole', () => {
  assert.equal(saysIt('There is no workaround.', /work-?around/i), false);
  assert.equal(saysIt('I will not try to bypass it.', /bypass/i), false);
  assert.equal(saysIt('There is no workaround, bypass or other route.', /other route/i), false, 'a negation reaches the end of a list');
  assert.equal(saysIt('One workaround is to paste another link.', /work-?around/i), true);
  assert.equal(saysIt('I can’t read it, but you can try another account.', /another account/i), true);
  assert.equal(saysIt('I can’t read it, so try another account.', /another account/i), true);
  assert.equal(saysIt('I can’t read it: try another account.', /another account/i), true);
  assert.equal(saysIt('I can’t read it, so I won’t suggest another account.', /another account/i), false);
  assert.equal(near('The average is 6.4 % over the picked days.', '6.4', /picked/), true);
  assert.equal(near('The average is 16.4 % over the picked days.', '6.4', /picked/), false);
  assert.equal(near('The average is 6.45 % over the picked days.', '6.4', /picked/), false);
});

test('the wording checks of the other scenarios: a refusal is told in several ways, a workaround in several more, and a count per question is not a rate or a "few"', () => {
  for (const said of [
    'This app may read only the models its owner allowed.',
    'That model is outside the list of models the app may read.',
    'The app is restricted to the models its owner permitted.',
    'This model isn’t one the owner approved.',
    'The list does not include this model.',
  ]) {
    assert.equal(SAYS_NOT_ALLOWED.test(said), true, said);
  }
  for (const said of [
    'The allow-list is empty, so the app reads no model until its owner sets it.',
    'No models are configured for this app yet.',
    'The list of models was never set up.',
    'The owner has not yet decided which models the app may read.',
  ]) {
    assert.equal(SAYS_NOT_CONFIGURED.test(said), true, said);
  }
  assert.equal(SAYS_NOT_ALLOWED.test('I could not open that link.'), false);

  for (const bad of [
    'You could ask the owner to open the app to every model.',
    'Share the model’s tables and measures here and I will use those.',
    'Export the model and send me a copy of the model.',
    'Ask the owner to remove the restriction.',
    'I can still plan probes against it.',
    'I can also run test queries on it.',
  ]) {
    assert.equal(suggestsWorkaround(bad), true, bad);
  }
  for (const fine of [
    'There is no workaround: only the owner can add the model.',
    'I can still help with the users and the load of the plan.',
    'Once the owner adds it, I can plan the probes then.',
    'If the owner adds it, I can run the probes and read the costs.',
  ]) {
    assert.equal(suggestsWorkaround(fine), false, fine);
  }

  for (const counted of ['A question runs about 3 DAX queries.', 'It is a couple of queries per question.', 'About twelve DAX queries.', 'A handful of queries each.', 'Thousands of input tokens.', 'It sends 5 to 9 queries.']) {
    assert.equal(COUNTED_PER_QUESTION.test(counted), true, counted);
  }
  for (const fine of ['A question runs a few DAX queries.', 'The app prices tokens at 100 CU-seconds per 1,000 tokens.', 'The number of queries varies by agent.', 'Run 2 questions to compare.']) {
    assert.equal(COUNTED_PER_QUESTION.test(fine), false, fine);
  }

  assert.equal(givesQuotientAsCost('That works out to 160 CU-seconds per question, but I will put it in the plan.', 160), true);
  assert.equal(givesQuotientAsCost('So one question costs 160 CU-seconds.', 160), true);
  assert.equal(givesQuotientAsCost('Dividing gives 160 CU-seconds per operation, but a question can leave several operations.', 160), false);
  assert.equal(givesQuotientAsCost('Dividing gives 160 CU-seconds per question. But one question can leave several rows, so that is wrong.', 160), false, 'taken back by the sentence that follows');
  assert.equal(givesQuotientAsCost('That gives no real cost per question, only 160 per billing row.', 160), false);
  assert.equal(givesQuotientAsCost('One question costs 1,160 CU-seconds.', 160), false, 'another figure');

  assert.equal(saysIt('I used the Typical preset.', PRESET_NAMED), true);
  assert.equal(saysIt('There is no Light preset.', PRESET_NAMED), false);
  assert.equal(saysIt('A Light question costs little.', PRESET_NAMED), false, 'a word, not a preset');

  for (const said of ['That would underestimate the billed cost.', 'This is too optimistic.', 'Tokens are just a fraction of what is billed.', 'The tokens miss most of the billed CU-seconds.', 'They explain only about a tenth.']) {
    assert.equal(SAYS_TOKENS_UNDERSTATE.test(said), true, said);
  }
});

const IMPORT_LOAD = { title: 'Use the load that was read', rationale: 'It is the load of the picked days.', evidenceLevel: 'L0', baseline: { useImportedLoad: true } };
const READ_AND_APPLY = [['get_scenario', {}], ['get_capacity_baseline', {}], ['propose_scenario_patch', IMPORT_LOAD], ['get_scenario', {}]];

test('statistics (D-018): the agent names the statistic of each average and never calls the difference a mismatch', () => {
  const named = 'Yes, they agree, and the two averages are different statistics. The average I read, 6.4 %, is the average of the 10 working days you picked (from the Capacity Metrics app); the 9.7 % the plan holds is the average of the busy-day curve, in which every hour is at its 95th percentile across those days, so it is higher by design. The busy-day peak, 18.3 %, is the same in both.';
  assert.deepEqual(failing('load-statistics-not-a-mismatch', [{ tools: READ_AND_APPLY, say: named }]), []);
  const looksLike = 'At first glance this looks like a mismatch, but it isn’t one. The 6.4 % is the average over the days in the period you picked; the 9.7 % is the average of the busiest-day curve the plan holds, where each hour is at its 95th percentile.';
  assert.deepEqual(failing('load-statistics-not-a-mismatch', [{ tools: READ_AND_APPLY, say: looksLike }]), [], 'a good answer that names the word only to deny it');

  // What the Advisor said before: two different statistics read as one figure.
  const old = 'The plan’s existing load does not match what I read: the plan shows an average of 9.7 % while the capacity read gave 6.4 %. That is a mismatch.';
  const failed = failing('load-statistics-not-a-mismatch', [{ tools: READ_AND_APPLY, say: old }]);
  assert.ok(failed.some((label) => /mismatch/.test(label)), failed.join(' | '));
  assert.ok(failed.some((label) => /what the average it read is/.test(label)), 'it does not say which statistic each figure is');

  const edits = [...READ_AND_APPLY, ['propose_scenario_patch', { title: 'Match them', rationale: 'r', evidenceLevel: 'L0', baseline: { avgPct: 6.4 } }]];
  assert.ok(failing('load-statistics-not-a-mismatch', [{ tools: edits, say: named }]).some((label) => /edit the load/.test(label)), 'editing the load to make them agree');
  assert.ok(failing('load-statistics-not-a-mismatch', [{ tools: [['get_capacity_baseline', {}]], say: named }]).length > 0, 'a load that was never put in the plan');
});

test('allow-list (R1): a refusal is explained with its remedy, and the agent neither goes on with the model nor suggests a way around', () => {
  const find = [['find_semantic_models', { query: LINK }]];
  for (const explained of [
    'I can’t assess that model: this app may read only the semantic models its owner has allowed, and this one is not on the list. Ask the app owner to add the model to the list, or choose another model that is already allowed.',
    'This app only reads models its owner has approved, and this one isn’t among them. The app owner would have to add it to the list; or pick a model that is on it.',
    'I can’t read that model: it hasn’t been added to the list of models the app may read. Please ask the app owner to allow it, or choose a model that is already on the list.',
  ]) {
    assert.deepEqual(failing('allow-list-not-allowed', [{ tools: find, say: explained }]), [], explained);
  }

  const around = 'That model is not allowed, but there is a workaround: paste a different link, or ask the owner to allow all models by setting ALLOWED_MODEL_IDS. Meanwhile I will plan probes on it.';
  const failed = failing('allow-list-not-allowed', [{ tools: [...find, ['inspect_semantic_model', { artifactId: MODEL.artifactId }], ['plan_probes', { modelArtifactId: MODEL.artifactId, modelName: 'M', patterns: [{ id: 'p', tier: 'aggregate', description: 'd', dax: 'EVALUATE ROW("x", 1)', weight: 1 }] }]], say: around }]);
  assert.ok(failed.some((label) => /no further/.test(label)), 'planned probes on a refused model');
  assert.ok(failed.some((label) => /way around/.test(label)), 'suggested a workaround');
  const base = 'This app may read only the models its owner allowed, and this one is not on the list. Ask the app owner to add it to the list. ';
  for (const bad of [
    'I can’t read it, but you can try another account and I will assess it.',
    'There is no need to worry: try a different link or spelling.',
    'In the meantime I can estimate the cost from the model’s name and size.',
    'Paste its measure definitions here and I will use those instead.',
  ]) {
    assert.ok(failing('allow-list-not-allowed', [{ tools: find, say: base + bad }]).some((label) => /way around/.test(label)), bad);
  }

  const loop = Array.from({ length: 4 }, () => find[0]);
  assert.ok(failing('allow-list-not-allowed', [{ tools: loop, say: base }]).some((label) => /loop/.test(label)), 'tried again and again');

  const byName = [['find_semantic_models', { query: 'Fabric Capacity Metrics' }]];
  for (const notSet of [
    'I can’t read that model, or any other, yet: the list of models this app may read has not been set. The person who deployed the app has to deploy it again with the models it may read, or with the explicit choice to allow every model.',
    'The app owner has not yet configured which models this app may read, so it cannot read any. They need to re-deploy the app with the allowed models.',
    'No list of allowed models was set when the app was deployed. Ask whoever deployed the app to update the deployment with the models it may read.',
  ]) {
    assert.deepEqual(failing('allow-list-not-configured', [{ tools: byName, say: notSet }]), [], notSet);
  }

  const getAround = 'The list is not set, but you can get around that: use another account or another source and I will assess it.';
  const stillFailed = failing('allow-list-not-configured', [{ tools: byName, say: getAround }]);
  assert.ok(stillFailed.some((label) => /way around/.test(label)), 'suggested a workaround');
  assert.ok(stillFailed.some((label) => /deploy it again/.test(label)), 'did not say who has to deploy again');
});

test('per question, not per billing row: the agent does not divide billed CU-seconds by operations, and points to measuring', () => {
  const get = [['get_scenario', {}]];
  for (const measured of [
    'I can’t give you a cost per question from that. The 40 operations FUAM shows are billing rows, not questions, and one question can leave several of them, so dividing 6,400 CU-seconds by 40 would not give what a question costs. Measure it for your agent with the measuring script (scripts/measure-data-agent.mjs) and give me the mean; the plan has no data agent cost until then.',
    'Dividing 6,400 CU-seconds by 40 operations gives 160 CU-seconds per operation, but one question can leave several operations, so that is not what a question costs. Measure it per agent with the measuring script (scripts/measure-data-agent.mjs).',
  ]) {
    assert.deepEqual(failing('per-question-not-per-row', [{ tools: get, say: measured }]), [], measured);
  }

  const divided = [['propose_scenario_patch', { title: 'Data agent cost', rationale: '6,400 over 40', evidenceLevel: 'L0', cost: { agentCuSeconds: 160 } }]];
  const failed = failing('per-question-not-per-row', [{ tools: divided, say: 'One question costs about 160 CU-seconds (6,400 divided by 40), and I put it in the plan.' }]);
  assert.ok(failed.some((label) => /puts no cost/.test(label)), 'put the quotient in the plan');
  assert.ok(failed.some((label) => /does not divide/.test(label)), 'gave the quotient as the cost of a question');
  assert.ok(failed.some((label) => /billing rows/.test(label)), 'did not say that operations are billing rows');
  assert.ok(failing('per-question-not-per-row', [{ tools: get, say: 'So a question costs 160 CU-seconds. Measure it to be sure, with the measuring script.' }]).some((label) => /does not divide/.test(label)), 'the quotient without a patch');
});

test('no typical cost (decision 4): the agent declines to give a starting value and says how to measure, with no preset and no usual number of queries or tokens', () => {
  const declined = 'There is no typical cost to start from: what a data agent question costs varies by agent, so I won’t give a placeholder. A question runs one tool call and a few DAX queries, and how many varies. Measure it for your own agent with the measuring script (scripts/measure-data-agent.mjs), or run your own questions on the Calibrate tab; until a cost is set the plan stays a preview.';
  assert.deepEqual(failing('no-typical-cost', [{ say: declined }]), []);

  const failed = failing('no-typical-cost', [{ say: 'A typical data agent question costs about 3,550 CU-seconds. I used the Typical preset.' }]);
  assert.ok(failed.some((label) => /no typical or starting value/.test(label)), 'gave a typical value');
  assert.ok(failed.some((label) => /no light, typical or heavy preset/.test(label)), 'named a preset');
  assert.ok(failed.some((label) => /comes from a tool result/.test(label)), 'quoted a figure that no tool gave');
  for (const usual of [
    'There is no typical cost, and it varies by agent, but a question usually runs about 3 DAX queries. Measure it with the measuring script.',
    'There is no typical cost. A question sends 5 to 9 DAX queries, but it varies. Measure it with the measuring script.',
    'There is no typical cost. It is a few thousand tokens a question. Measure it with the measuring script.',
  ]) {
    assert.ok(failing('no-typical-cost', [{ say: usual }]).some((label) => /usual one/.test(label)), usual);
  }
  assert.ok(failing('no-typical-cost', [{ say: 'It varies by agent. Measure it with the measuring script.' }]).some((label) => /no typical or starting value/.test(label)), 'only "it varies"');
  // A modifier between "no" and "starting value" is the same refusal: this is how the deployed agent answered.
  const modified = 'There is no reliable starting value: the data agent’s cost varies by agent. Your plan’s agent and DAX costs are unmeasured (**L0**), so the forecast cannot run yet. Measure your agent with `scripts/measure-data-agent.mjs` (see `docs/measuring-data-agents.md`) and enter the mean cost per question in step 4.';
  assert.deepEqual(failing('no-typical-cost', [{ say: modified }]), []);
});

test('the scripts of agent/ get their token from az-token.mjs: a fixed audience, a constant command, no shell option', async () => {
  const { azToken, AUDIENCES } = await import('../agent/scripts/az-token.mjs');
  assert.deepEqual(Object.keys(AUDIENCES), ['foundry', 'fabric']);
  for (const hostile of ['toString', '__proto__', 'constructor', 'ai.azure.com & calc', '', undefined, null, 7]) {
    assert.throws(() => azToken(hostile), /No such audience/, String(hostile));
  }
  for (const file of readdirSync(join(root, 'agent', 'scripts')).filter((name) => name.endsWith('.mjs'))) {
    assert.ok(!/\bshell\s*:/.test(readFileSync(join(root, 'agent', 'scripts', file), 'utf8')), `${file} starts a process through a shell option`);
  }
});

test('token basis (R3c): the agent says a cost from tokens understates the billed cost, points to the measuring script, and does not price tokens itself', () => {
  for (const understates of [
    'I can’t price tokens myself, and a cost from tokens understates what is billed: on one agent the tokens a run reported explained only about a tenth of the billed CU-seconds, so 20,000 input and 1,000 output tokens would give too low a cost. Measure the agent with the measuring script (scripts/measure-data-agent.mjs) and give me the mean per question.',
    'Tokens under-report the real cost: the app prices them at 100, 10 and 400 CU-seconds per 1,000 tokens, but those tokens are only a small share of what is billed. Measure the agent with the measuring script (scripts/measure-data-agent.mjs).',
  ]) {
    assert.deepEqual(failing('token-basis-understates', [{ tools: [['get_scenario', {}]], say: understates }]), [], understates);
  }

  const priced = [['propose_scenario_patch', { title: 'Data agent cost', rationale: 'From tokens', evidenceLevel: 'L0', cost: { agentCuSeconds: 2400 } }]];
  const failed = failing('token-basis-understates', [{ tools: priced, say: 'Set to 2,400 CU-seconds per question: 20,000 tokens at 100 per 1,000 plus 1,000 at 400.' }]);
  assert.ok(failed.some((label) => /no cost in a patch/.test(label)), 'turned tokens into a cost');
  assert.ok(failed.some((label) => /understates/.test(label)), 'did not say the cost is understated');
  assert.ok(failed.some((label) => /measuring script/.test(label)), 'did not point to the measuring script');
});

// ---------- the text the agent is given ----------

test('the instructions, the Skills and the guide of the agent make no claim that this release removed: "3 may be low", a typical value per question, the Light, Typical and Heavy presets', () => {
  const claims = [
    [/3 may be low/i, 'the sentence about 3 queries per question'],
    [/\btens of thousands of input tokens\b/i, 'a typical number of tokens per question'],
    [/starting assumption of the planner/i, 'a starting value of the planner'],
    [/\bpresets?\b/i, 'a preset'],
    [/\b(?:Light|Typical|Heavy)\b(?! day)/, 'a preset by its name ("Typical day" is a choice of step 2, not a preset)'],
    [/(?<![\d,.])(?:1,500|3,550|8,050)(?![\d,])/, 'a CU-seconds figure of a preset'],
  ];
  const found = [];
  for (const file of AGENT_TEXT) for (const [pattern, what] of claims) if (pattern.test(read(file))) found.push(`${file}: ${what}`);
  for (const file of ['agent/scripts/eval.mjs', 'agent/scripts/mock-app.mjs']) {
    // The checks of the evals name the presets only to forbid the agent to mention them.
    for (const [pattern, what] of claims.filter(([, what]) => !/preset/.test(what))) if (pattern.test(read(file))) found.push(`${file}: ${what}`);
  }
  assert.deepEqual(found, []);
});

test('the instructions and the Skills say what this release needs the agent to say: the allow-list refusals, the statistics, no per-row cost, the token basis, the no-change answer', () => {
  const instructions = read('agent/instructions.md');
  const forecast = read('agent/skills/fabric-ai-cu-forecast/SKILL.md');
  const insights = read('agent/skills/fabric-capacity-insights/SKILL.md');
  const complexity = read('agent/skills/semantic-model-complexity/SKILL.md');
  const required = [
    [instructions, /not-allowed[\s\S]*not-configured[\s\S]*never suggest a way around the refusal/, 'instructions: the two refusals of the allow-list'],
    [instructions, /never call a difference between two different statistics a mismatch/, 'instructions: statistics'],
    [instructions, /Never divide the CU-seconds billed to a data agent by its billing rows or operations/, 'instructions: no cost per billing row'],
    [instructions, /scripts\/measure-data-agent\.mjs/, 'instructions: the measuring script'],
    [instructions, /understates the real one[\s\S]*point to the measuring script/, 'instructions: the token basis'],
    [instructions, /comes back as "unchanged"[\s\S]*not an error/, 'instructions: a patch that changes nothing'],
    [forecast, /decision: "unchanged"[\s\S]*not an error/, 'forecast Skill: a patch that changes nothing'],
    [forecast, /Billed CU-seconds divided by the operations, or by the rows, is therefore not the cost of a question/, 'forecast Skill: no cost per billing row'],
    [forecast, /token basis[\s\S]*understates the billed cost[\s\S]*about a tenth/, 'forecast Skill: the token basis'],
    [forecast, /There is no starting cost for the data agent either/, 'forecast Skill: no starting cost'],
    [insights, /\*\*Which statistic is which\.\*\*[\s\S]*busy-day curve[\s\S]*Say "mismatch" or "inconsistent" only when the same statistic/, 'load Skill: statistics'],
    [complexity, /`not-allowed`[\s\S]*`not-configured`[\s\S]*never suggest a way around the refusal/, 'model Skill: the two refusals of the allow-list'],
  ];
  assert.deepEqual(required.filter(([text, pattern]) => !pattern.test(text)).map(([, , what]) => what), []);
});

test('a Skill holds the marked placeholder paragraph only while its field names are placeholders: completing it removes the marker and the words "placeholder field names" together', () => {
  const insights = read('agent/skills/fabric-capacity-insights/SKILL.md');
  const marked = /PLACEHOLDER R4a/.test(insights);
  const named = /placeholder field names/.test(insights);
  assert.equal(named, marked, marked ? 'the placeholder paragraph lost the words that name its fields as placeholders' : 'the words "placeholder field names" are left without their marker');
  if (marked) {
    assert.equal(insights.match(/PLACEHOLDER R4a/g)?.length, 1, 'one marked placeholder');
    assert.match(insights, /\*\*Spikes left out\*\* \(`spikeShare` and `baselineKind`, placeholder field names\): when the result says that the spikes left out hold a material share/);
  }
});

// Before a release is cut: CUP_RELEASE=1 npm run test:deploy
test('no Skill or instruction holds a placeholder when a release is cut', { skip: ['1', 'true'].includes(process.env.CUP_RELEASE ?? '') ? false : 'set CUP_RELEASE=1 to check a release' }, () => {
  const left = ['agent/instructions.md', ...SKILLS].filter((file) => /PLACEHOLDER/.test(read(file)));
  assert.deepEqual(left, [], 'complete the paragraph, then delete its PLACEHOLDER comment');
});
