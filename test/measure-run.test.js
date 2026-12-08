import test from 'node:test';
import assert from 'node:assert/strict';
import { CLOCK_REFUSE_MS, LATENCY_ALLOWANCE_MS, MAX_EVENT_AGE_MS, SETTLE_MAX_MS, objectIdOf, runMeasurement } from '../scripts/lib/measure-run.mjs';
import { EventsError } from '../scripts/lib/measure-events.mjs';
import { RouteError } from '../scripts/lib/measure-route.mjs';
import { parseArgs } from '../scripts/lib/measure-options.mjs';
import { validateMeasurement } from '../scripts/lib/measure-result.mjs';
import { IDS, MINUTE, OUTPUT_FILE, QUESTIONS_FILE, agentRowCu, daxOperationCu, lines, makeWorld, minutesOf, refusal } from '../scripts/__fixtures__/measure-world.mjs';

const URI = 'https://abc-123.z1.kusto.fabric.microsoft.com';
const BASE_ARGS = ['--workspace', 'Sales', '--agent', 'Sales agent', '--questions', QUESTIONS_FILE, '--events-uri', URI, '--output', OUTPUT_FILE];
const ALL = ['--allow-all-models'];
const run = (world, extra = ALL) => runMeasurement(parseArgs([...BASE_ARGS, ...extra]), world.io);
const said = (world) => world.out.join('\n');
const warned = (world) => world.err.join('\n');
const result = (world) => JSON.parse(world.files.get(OUTPUT_FILE));
const iso = (ms) => new Date(ms).toISOString();
const sendsNothing = (world) => assert.ok(!world.calls.includes('ask'), 'no question was sent');

test('the questions are sent in the order of the file, each at least 55 s after the previous answer and never in the accounting minute of the previous one', async () => {
  // The first answer comes 15 s into a minute that it ends 2 s into: the next question waits for the next minute rather than for the 55 s only.
  const world = makeWorld({ start: Date.parse('2026-12-08T09:02:47.000Z'), questionsText: lines('A', 'B', 'C', 'D') });
  const done = await run(world);
  assert.equal(done.exitCode, 0, warned(world));
  assert.deepEqual(world.asks.map((ask) => ask.text), ['A', 'B', 'C', 'D']);
  const gaps = world.asks.slice(1).map((ask, i) => ask.askedServer - world.asks[i].answeredServer);
  assert.deepEqual(gaps, [63_000, 55_000, 55_000], 'the first wait was made longer by the minute of the capacity, the others are the spacing');
  world.asks.slice(1).forEach((ask, i) => {
    const previous = world.asks[i];
    assert.ok(Math.floor((ask.askedServer - 5000) / MINUTE) > Math.floor((previous.answeredServer + 5000) / MINUTE), `questions ${i + 1} and ${i + 2} share a minute`);
  });
  assert.deepEqual(world.asks.map((ask) => ask.stage), ['draft', 'draft', 'draft', 'draft']);
});

test('a longer spacing is kept, and the least spacing is not a suggestion: the options refuse less than 55 s', async () => {
  const world = makeWorld({ questionsText: lines('A', 'B') });
  await run(world, [...ALL, '--spacing-seconds', '90']);
  assert.equal(world.asks[1].askedServer - world.asks[0].answeredServer, 90_000);
  const refused = makeWorld();
  const done = await run(refused, [...ALL, '--spacing-seconds', '30']);
  assert.equal(done.exitCode, 1);
  assert.match(warned(refused), /--spacing-seconds must be a number of at least 55/);
  assert.deepEqual(refused.calls, []);
});

test('the result has what each question billed: the agent’s rows of its minutes, and its DAX queries, in CU-seconds, and the summary is over the totals', async () => {
  const world = makeWorld();
  const done = await run(world);
  assert.equal(done.exitCode, 0, warned(world));
  const file = result(world);
  assert.deepEqual(validateMeasurement(file), { ok: true, errors: [] });
  assert.equal(file.agent.workspaceId, IDS.workspace);
  assert.equal(file.agent.agentId, IDS.agent);
  assert.equal(file.agent.name, 'Sales agent');
  assert.deepEqual(file.events, { source: 'capacity events (accelerator)', latencyAllowanceSeconds: 75 });
  assert.deepEqual(file.questions.map((q) => q.id), ['q1', 'q2', 'q3']);
  file.questions.forEach((q, i) => {
    const ask = world.asks[i];
    const minutes = minutesOf(ask.askedServer, ask.answeredServer);
    const agentMs = minutes.reduce((sum, _, b) => sum + agentRowCu(i, b), 0);
    assert.equal(q.askedAt, iso(ask.askedServer));
    assert.equal(q.answeredAt, iso(ask.answeredServer));
    assert.equal(q.agentBillingRows, minutes.length);
    assert.equal(q.agentCuSeconds, agentMs / 1000);
    assert.equal(q.background, true);
    assert.equal(q.daxQueries, 1);
    assert.equal(q.daxCuSeconds, daxOperationCu(i) / 1000);
    assert.equal(q.totalCuSeconds, (agentMs + daxOperationCu(i)) / 1000);
    assert.equal(q.toolCalls, 1);
  });
  assert.equal(file.summary.questions, 3);
  assert.equal(file.summary.maxCuSeconds, file.questions[2].totalCuSeconds);
  assert.equal(file.summary.medianCuSeconds, file.questions[1].totalCuSeconds);
});

test('the table names questions by their number only, and gives n, mean, median, P95 and maximum, with the reminder about P95 for a small sample', async () => {
  const world = makeWorld();
  await run(world);
  const text = said(world);
  assert.match(text, /^Question +Agent CU-s +Billing rows +DAX queries +DAX CU-s +Total CU-s$/m);
  for (const id of ['q1', 'q2', 'q3']) assert.match(text, new RegExp(`^${id} +[\\d.]+ +\\d+ +\\d+ +[\\d.]+ +[\\d.]+$`, 'm'));
  const file = result(world);
  assert.match(text, new RegExp(`n = 3 .*mean ${file.summary.meanCuSeconds.toFixed(3)}, median ${file.summary.medianCuSeconds.toFixed(3)}, P95 ${file.summary.p95CuSeconds.toFixed(3)}, maximum ${file.summary.maxCuSeconds.toFixed(3)}`));
  assert.match(text, /fewer than 20 questions the P95 is close to the maximum/);
  for (const line of ['First question', 'Second question', 'Third question']) assert.ok(!text.includes(line) && !warned(world).includes(line), 'a question’s text is not printed');
});

test('with 20 questions or more the reminder is not made', async () => {
  const many = lines(...Array.from({ length: 20 }, (_, i) => `question ${i + 1}`));
  const world = makeWorld({ questionsText: many, answerMs: 10_000 });
  await run(world, [...ALL, '--max-questions', '20']);
  assert.doesNotMatch(said(world), /fewer than 20 questions/);
  assert.equal(result(world).summary.questions, 20);
});

// ---- the budget ----
test('more questions than the budget is refused before anything is asked of anyone, and the budget can be set, never exceeded', async () => {
  const world = makeWorld({ questionsText: lines(...Array.from({ length: 31 }, (_, i) => `question ${i + 1}`)) });
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.match(warned(world), /holds 31 questions, more than the budget of 30 \(--max-questions\)/);
  assert.deepEqual(world.calls, [], 'no call to Fabric, to the accelerator or to the agent');
  assert.equal(world.files.has(OUTPUT_FILE), false);

  const three = makeWorld();
  assert.equal((await run(three, [...ALL, '--max-questions', '2'])).exitCode, 1);
  assert.deepEqual(three.calls, []);
  const exactly = makeWorld();
  assert.equal((await run(exactly, [...ALL, '--max-questions', '3'])).exitCode, 0);
  assert.equal(exactly.asks.length, 3);
});

test('a file with no question, or a missing one, is refused with nothing sent', async () => {
  const empty = makeWorld({ questionsText: '# nothing\n\n' });
  assert.equal((await run(empty)).exitCode, 1);
  assert.match(warned(empty), /holds no question/);
  const missing = makeWorld();
  missing.files.delete(QUESTIONS_FILE);
  assert.equal((await run(missing)).exitCode, 1);
  assert.match(warned(missing), /questions file "questions\.txt" cannot be read/);
  assert.deepEqual([empty.calls, missing.calls], [[], []]);
});

test('an output file that cannot be written is found before any question is sent, and a result that could not be written is not reported as written: its figures are printed so that they are not lost', async () => {
  const closed = makeWorld();
  closed.io.files.checkWritable = () => { throw new Error('EACCES'); };
  const done = await run(closed);
  assert.equal(done.exitCode, 1);
  assert.match(warned(closed), /The output file result\.json cannot be written \(the folder may be read-only or the disk full\)\.\s+Nothing was sent/);
  assert.deepEqual(closed.calls, []);

  const world = makeWorld();
  world.io.files.writeNew = () => { throw new Error('ENOSPC'); };
  const failed = await run(world);
  assert.equal(failed.exitCode, 1);
  assert.match(warned(world), /could not be written to result\.json/);
  assert.doesNotMatch(said(world), /^Written:/m);
  assert.match(said(world), /"schema": "ai-capacity-planner\/data-agent-measurement\/1"/);
  assert.match(said(world), /^q1 +/m);
});

test('a folder that does not exist is found before anything is asked, and so is a file that exists', async () => {
  const world = makeWorld();
  world.files.set(OUTPUT_FILE, 'precious');
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.match(warned(world), /result\.json already exists.*never overwrites/);
  assert.deepEqual(world.calls, []);
  assert.equal(world.files.get(OUTPUT_FILE), 'precious');
  const noFolder = makeWorld();
  noFolder.io.files.directoryExists = () => false;
  assert.equal((await run(noFolder)).exitCode, 1);
  assert.match(warned(noFolder), /folder of the output file does not exist/);
});

// ---- the models ----
test('the models of the agent must be in the allow-list, and a model that is not stops the run before any question is sent', async () => {
  const outside = makeWorld({ declared: [IDS.modelA] });
  const done = await run(outside, ['--allowed-models', IDS.modelB]);
  assert.equal(done.exitCode, 1);
  assert.match(warned(outside), new RegExp(`${IDS.modelA}.* not in --allowed-models`));
  assert.match(warned(outside), /Nothing was sent/);
  sendsNothing(outside);
  assert.deepEqual(outside.calls, ['resolveWorkspace', 'resolveAgent', 'dataSources']);

  const inside = makeWorld({ declared: [IDS.modelA] });
  assert.equal((await run(inside, ['--allowed-models', `${IDS.modelB}, ${IDS.modelA.toUpperCase()}`])).exitCode, 0);
  assert.equal(inside.asks.length, 3);
});

test('a stage that the agent does not have is refused in words that say so, whatever the allow-list: the remedy is the other stage, not another option', async () => {
  const world = makeWorld({ definition: 'no-stage' });
  const done = await run(world, ['--allowed-models', IDS.modelA, '--stage', 'published']);
  assert.equal(done.exitCode, 1);
  assert.match(warned(world), /The agent has no published stage \(The definition of the agent has no published stage\.\)\.\s+Ask the draft with --stage draft, or publish the agent/);
  assert.doesNotMatch(warned(world), /allow-all-models/);
  sendsNothing(world);
  const open = makeWorld({ definition: 'no-stage' });
  assert.equal((await run(open, [...ALL, '--stage', 'published'])).exitCode, 1);
  sendsNothing(open);
});

test('when the models of the agent cannot be read, an allow-list cannot be checked, so the run is refused; with --allow-all-models it goes on and learns the models from the answers', async () => {
  const listed = makeWorld({ definition: 'unreadable' });
  assert.equal((await run(listed, ['--allowed-models', IDS.modelA])).exitCode, 1);
  assert.match(warned(listed), /cannot be checked before a question is sent/);
  assert.match(warned(listed), /HTTP 403 \(InsufficientPrivileges\)/);
  assert.match(warned(listed), /--allow-all-models/);
  sendsNothing(listed);

  const open = makeWorld({ definition: 'unreadable' });
  assert.equal((await run(open)).exitCode, 0, warned(open));
  assert.match(warned(open), /Could not read the models of the agent/);
  assert.match(warned(open), /so it is not checked beforehand that the accelerator holds the capacity they run on, nor whether anybody is using them/, 'what is not checked is said in the same sentence');
  assert.deepEqual(result(open).questions.map((q) => q.daxQueries), [1, 1, 1], 'the DAX queries were found on the model that the answers named');
});

test('a model that the answers name and the allow-list does not is a stop: no further question is sent, and what was measured before it is kept', async () => {
  const world = makeWorld({ declared: [IDS.modelA], outcome: (i) => (i === 2 ? { ok: true, httpStatus: 200, status: 'completed', toolCalls: 1, models: [IDS.modelB] } : undefined), questionsText: lines('A', 'B', 'C', 'D', 'E') });
  const done = await run(world, ['--allowed-models', IDS.modelA]);
  assert.equal(done.exitCode, 1);
  assert.equal(world.asks.length, 3, 'the fourth was not sent');
  assert.match(warned(world), new RegExp(`q3 used the semantic model ${IDS.modelB}, which is not in --allowed-models`));
  assert.deepEqual(result(world).questions.map((q) => q.id), ['q1', 'q2'], 'the question that used the model is not in the result');
});

test('a failed answer that names a model outside the allow-list stops the run as well: the stop does not wait for an answer that worked', async () => {
  const failed = { ok: false, httpStatus: 200, status: 'failed', toolCalls: 1, models: [IDS.modelB], reason: 'The agent answered with a failure.' };
  const world = makeWorld({ declared: [IDS.modelA], outcome: (i) => (i === 1 ? failed : undefined), questionsText: lines('A', 'B', 'C', 'D') });
  const done = await run(world, ['--allowed-models', IDS.modelA]);
  assert.equal(done.exitCode, 1);
  assert.equal(world.asks.length, 2, 'the third was not sent');
  assert.match(warned(world), new RegExp(`q2 used the semantic model ${IDS.modelB}, which is not in --allowed-models`));
});

test('an agent with other kinds of data source says that only the semantic models are measured, and one with none says that there is no DAX to measure', async () => {
  const mixed = makeWorld({ otherSources: 2 });
  await run(mixed);
  assert.match(warned(mixed), /2 data sources that are not semantic models/);
  const none = makeWorld({ declared: [], toolCalls: 0, touched: [] });
  assert.equal((await run(none)).exitCode, 0, warned(none));
  assert.match(warned(none), /no semantic model/);
  assert.deepEqual(result(none).questions.map((q) => [q.daxQueries, q.toolCalls]), [[0, 0], [0, 0], [0, 0]]);
});

// ---- the accelerator ----
test('an accelerator that has received no event for a while is refused before any question: the Eventstream is not running, or the capacity is quiet, and the message says what to look at', async () => {
  const world = makeWorld({ newestAgeMs: MAX_EVENT_AGE_MS + 60_000 });
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.match(warned(world), /newest event of the capacity .* is 16 minutes old|has not received an event for 16 minutes/);
  assert.match(warned(world), /Eventstream.*Running.*Failed/s);
  assert.match(warned(world), /quiet capacity reports nothing.*ask the agent a question by hand/s);
  assert.match(warned(world), /Nothing was sent/);
  sendsNothing(world);
  assert.equal(MAX_EVENT_AGE_MS, 15 * 60_000);
  const fresh = makeWorld({ newestAgeMs: MAX_EVENT_AGE_MS - 1000 });
  assert.equal((await run(fresh)).exitCode, 0);
});

test('an accelerator that does not hold the capacity of the agent, or of one of its models, is refused: the questions would leave no rows to read', async () => {
  const noAgentCapacity = makeWorld({ held: [IDS.modelsCapacity] });
  assert.equal((await run(noAgentCapacity)).exitCode, 1);
  assert.match(warned(noAgentCapacity), new RegExp(`holds no event of the capacity ${IDS.capacity} \\(the capacity of the agent\\) in the last 24 hours`));
  assert.match(warned(noAgentCapacity), /holds events of 1 capacity/);
  assert.match(warned(noAgentCapacity), /ask the agent a question by hand/, 'a capacity that was quiet for a day looks the same');
  sendsNothing(noAgentCapacity);

  const empty = makeWorld({ held: [] });
  assert.equal((await run(empty)).exitCode, 1);
  assert.match(warned(empty), /holds no event of the capacity/);

  const modelElsewhere = makeWorld({ modelsWorkspace: IDS.modelsWorkspace, modelsCapacity: IDS.modelsCapacity, held: [IDS.capacity] });
  assert.equal((await run(modelElsewhere)).exitCode, 1);
  assert.match(warned(modelElsewhere), new RegExp(`holds no event of the capacity ${IDS.modelsCapacity} \\(the capacity of a model\\)`));
  assert.ok(modelElsewhere.calls.includes('workspaceCapacity'));
  sendsNothing(modelElsewhere);

  const both = makeWorld({ modelsWorkspace: IDS.modelsWorkspace, modelsCapacity: IDS.modelsCapacity, held: [IDS.capacity, IDS.modelsCapacity] });
  assert.equal((await run(both)).exitCode, 0, warned(both));

  // A person with Read on a model but no role in its workspace cannot see which capacity it runs on: that is said, and does not stop the run.
  const unseen = makeWorld({ modelsWorkspace: IDS.modelsWorkspace });
  unseen.route.workspaceCapacity = async () => { throw new RouteError('You cannot read the workspace 1212 (HTTP 403).', { status: 403 }); };
  assert.equal((await run(unseen, ['--allowed-models', IDS.modelA])).exitCode, 0, warned(unseen));
  assert.match(warned(unseen), /Which capacity the workspace of a model runs on could not be read .*HTTP 403.*not checked that the accelerator holds/s);
});

test('the clock of this computer against the accelerator’s: a few seconds are corrected and said, a minute or more is refused', async () => {
  const world = makeWorld({ offsetMs: 10_000 });
  assert.equal((await run(world)).exitCode, 0, warned(world));
  const file = result(world);
  assert.equal(file.events.clockOffsetMs, 10_000);
  assert.equal(file.questions[0].askedAt, iso(world.asks[0].askedLocal - 10_000), 'the times in the file are the accelerator’s');
  assert.match(said(world), /10 seconds ahead of the accelerator.* corrected/);
  assert.equal(CLOCK_REFUSE_MS, 60_000);

  const behind = makeWorld({ offsetMs: CLOCK_REFUSE_MS + 1000 });
  assert.equal((await run(behind)).exitCode, 1);
  assert.match(warned(behind), /clock of this computer is 61 seconds ahead of the accelerator's.*Set it right/);
  sendsNothing(behind);
  const slow = makeWorld({ offsetMs: -CLOCK_REFUSE_MS - 5000 });
  await run(slow);
  assert.match(warned(slow), /65 seconds behind/);

  const small = makeWorld({ offsetMs: 400 });
  await run(small);
  assert.equal('clockOffsetMs' in result(small).events, false);
});

// ---- the dry run ----
test('a dry run checks everything and sends nothing: it prints the plan, the budget and the cost as a multiple of what will be measured, and writes no file', async () => {
  const world = makeWorld();
  const done = await run(world, [...ALL, '--dry-run']);
  assert.equal(done.exitCode, 0, warned(world));
  sendsNothing(world);
  assert.deepEqual(world.calls, ['resolveWorkspace', 'resolveAgent', 'dataSources', 'serverClock', 'capacities', 'workloadBase', 'modelOperations', 'agentRows']);
  const text = said(world);
  assert.match(text, /3 questions \(q1 to q3\)/);
  assert.match(text, /Budget: at most 30 questions; this run sends 3/);
  assert.match(text, /55 seconds after each answer/);
  assert.match(text, /about 3 times the mean cost of a question that it measures/);
  assert.match(text, /Dry run: nothing was sent/);
  assert.equal(world.files.has(OUTPUT_FILE), false);
  assert.deepEqual(world.sleeps, []);
});

test('whether the models are in use is said before the run: an idle model is loaded by the first question, and a busy one makes the DAX figures high', async () => {
  const idle = makeWorld();
  await run(idle, [...ALL, '--dry-run']);
  assert.match(said(idle), /The models had no query in the last 10 minutes: they are idle, and the first question may make Fabric load them/);
  assert.doesNotMatch(warned(idle), /ran on the models in the last 10 minutes/);

  const recent = { rowId: 'recent', itemId: IDS.modelA, operationName: 'Query', startMs: Date.parse('2026-12-08T08:58:07.000Z'), durationMs: 30, cuMs: 496 };
  const busy = makeWorld({ extraOperations: [recent, { ...recent, rowId: 'recent-2' }, { ...recent, rowId: 'recent-xmla', operationName: 'XMLA Read Operation' }] });
  assert.equal((await run(busy, [...ALL, '--dry-run'])).exitCode, 0);
  assert.match(warned(busy), /2 Query operations ran on the models in the last 10 minutes: other people use them/);
  assert.doesNotMatch(said(busy), /they are idle/);

  const unknown = makeWorld({ definition: 'unreadable' });
  await run(unknown, [...ALL, '--dry-run']);
  assert.ok(!unknown.calls.includes('modelOperations'), 'with no known model there is nothing to ask about');

  const used = makeWorld({ extraAgentRows: [{ rowId: 'earlier', startMs: Date.parse('2026-12-08T08:57:00.000Z'), durationMs: 60_000, cuMs: 1_000_000, utilization: 'Background', identity: IDS.other, status: 'Success' }] });
  await run(used, [...ALL, '--dry-run']);
  assert.match(warned(used), /The agent had 1 AI Query row in the last 10 minutes: somebody used it/);
  assert.doesNotMatch(warned(idle), /The agent had/);
});

test('a dry run still refuses what a run refuses: a model outside the allow-list, a stale accelerator, too many questions', async () => {
  const stale = makeWorld({ newestAgeMs: 3_600_000 });
  assert.equal((await run(stale, [...ALL, '--dry-run'])).exitCode, 1);
  const model = makeWorld();
  assert.equal((await run(model, ['--allowed-models', IDS.modelB, '--dry-run'])).exitCode, 1);
  const many = makeWorld({ questionsText: lines(...Array.from({ length: 40 }, (_, i) => `q${i}`)) });
  assert.equal((await run(many, [...ALL, '--dry-run'])).exitCode, 1);
});

// ---- the rows: late ones, missing ones ----
test('rows are not read before the 75 s that they can take, and a row that comes late is waited for', async () => {
  const world = makeWorld({ lateness: (index) => (index === 2 ? 100_000 : 60_000) });
  const reads = [];
  const read = world.events.agentRows;
  world.events.agentRows = async (...args) => { if (world.asks.length === 3) reads.push(world.server()); return read(...args); };
  const done = await run(world);
  assert.equal(done.exitCode, 0, warned(world));
  const lastAnswer = world.asks[2].answeredServer;
  assert.equal(LATENCY_ALLOWANCE_MS, 75_000);
  assert.ok(reads[0] >= lastAnswer + 75_000, 'nothing was read earlier than 75 s after the last answer');
  assert.ok(reads.length >= 3, `the read was repeated until the late row was there and nothing changed (${reads.length} reads)`);
  assert.equal(result(world).questions.length, 3);
  assert.equal(result(world).questions[2].agentBillingRows, minutesOf(world.asks[2].askedServer, world.asks[2].answeredServer).length);
});

test('a question whose rows never arrive is left out, with the others kept, after a wait that has an end, and the run says that its result is partial', async () => {
  const world = makeWorld({ lateness: (index) => (index === 1 ? Number.POSITIVE_INFINITY : 60_000) });
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.deepEqual(result(world).questions.map((q) => q.id), ['q1', 'q3']);
  assert.match(warned(world), /q2: no AI Query row of the agent was found/);
  assert.match(warned(world), /partial/i);
  const waited = world.server() - world.asks[2].answeredServer;
  assert.ok(waited >= LATENCY_ALLOWANCE_MS + SETTLE_MAX_MS && waited < LATENCY_ALLOWANCE_MS + SETTLE_MAX_MS + 60_000, `waited ${waited} ms after the last answer`);
  assert.equal(SETTLE_MAX_MS, 300_000);
});

test('when no question has a row, nothing is written: a result of nothing would be taken for a measurement of zero', async () => {
  const world = makeWorld({ lateness: Number.POSITIVE_INFINITY });
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.equal(world.files.has(OUTPUT_FILE), false);
  assert.match(warned(world), /No question has a row in the accelerator.*nothing was written/s);
});

test('the rows of other people are left out of the question that they fall in: the agent’s rows of another identity, and operations of the models between the questions are counted apart', async () => {
  // A spacing of two minutes leaves a minute of the capacity between the questions that belongs to none of them.
  const args = [...ALL, '--spacing-seconds', '120'];
  const probe = makeWorld();
  await run(probe, args);
  const first = probe.asks[0];
  const stranger = { rowId: 'stranger', startMs: Math.floor(first.askedServer / MINUTE) * MINUTE, durationMs: MINUTE, cuMs: 9_000_000, utilization: 'Background', identity: IDS.other, status: 'Success' };
  const outside = { rowId: 'outside', startMs: Math.floor(first.askedServer / MINUTE) * MINUTE + MINUTE, durationMs: MINUTE, cuMs: 7_000_000, utilization: 'Background', identity: IDS.me, status: 'Success' };
  const between = { rowId: 'between', itemId: IDS.modelA, operationName: 'Query', startMs: first.answeredServer + 20_000, durationMs: 40, cuMs: 999 };
  const world = makeWorld({ extraAgentRows: [stranger, outside], extraOperations: [between] });
  const done = await run(world, args);
  assert.equal(done.exitCode, 0, warned(world));
  assert.deepEqual(result(world).questions.map((q) => q.agentCuSeconds), result(probe).questions.map((q) => q.agentCuSeconds), 'the figures are those of the questions alone');
  assert.deepEqual(result(world).questions.map((q) => q.daxCuSeconds), result(probe).questions.map((q) => q.daxCuSeconds));
  assert.match(said(world) + warned(world), /1 AI Query row of other people .*left out/);
  assert.match(warned(world), /1 operation of the models ran between your questions.*other people use them/s);
  assert.match(warned(world), /1 AI Query row of the agent .* belongs to no question/);
});

test('when the identity of the person is not known, or no row carries it, every row in the windows counts and the result says that it could not tell', async () => {
  const probe = makeWorld();
  await run(probe);
  const first = probe.asks[0];
  const other = { rowId: 'other', startMs: Math.floor(first.askedServer / MINUTE) * MINUTE, durationMs: MINUTE, cuMs: 5_000_000, utilization: 'Background', identity: IDS.other, status: 'Success' };
  const unknown = makeWorld({ me: null, extraAgentRows: [other] });
  await run(unknown);
  assert.equal(result(unknown).questions[0].agentCuSeconds, result(probe).questions[0].agentCuSeconds + 5000);
  assert.match(warned(unknown), /identity of the signed-in user is not known.*every row in the windows was counted/s);
  const stranger = makeWorld({ me: IDS.other, extraAgentRows: [] });
  await run(stranger);
  assert.match(warned(stranger), /No AI Query row carries your identity.*every row in the windows was counted/s);
});

test('the model that was idle is loaded by the first question: that operation is listed apart and left out of its DAX figures', async () => {
  const world = makeWorld({ idle: true, extraOperations: [{ rowId: 'load', itemId: IDS.modelA, operationName: 'Query', startMs: Date.parse('2026-12-08T09:03:16.000Z'), durationMs: 20, cuMs: 256 }] });
  const done = await run(world);
  assert.equal(done.exitCode, 0, warned(world));
  const [first, second] = result(world).questions;
  assert.equal(first.daxQueries, 1);
  assert.equal(first.daxCuSeconds, daxOperationCu(0) / 1000);
  assert.equal(first.modelLoads, 1);
  assert.equal(first.modelLoadCuSeconds, 0.256);
  assert.equal('modelLoads' in second, false);
  assert.match(said(world) + warned(world), /1 model load.* left out of the DAX figures.*q1/s);
});

// ---- when things go wrong ----
test('a question that failed is left out and the others go on; its own rows are not given to its neighbours', async () => {
  const failed = { ok: false, httpStatus: 200, status: 'failed', toolCalls: 0, models: [], reason: 'The agent answered with a failure (rate_limit_exceeded).' };
  const world = makeWorld({ outcome: (i) => (i === 1 ? failed : undefined) });
  const clean = makeWorld();
  await run(clean);
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.equal(world.asks.length, 3);
  assert.deepEqual(result(world).questions.map((q) => q.id), ['q1', 'q3']);
  assert.deepEqual(result(world).questions.map((q) => q.agentCuSeconds), [result(clean).questions[0].agentCuSeconds, result(clean).questions[2].agentCuSeconds]);
  assert.match(warned(world), /q2: The agent answered with a failure \(rate_limit_exceeded\)/);
});

test('three questions in a row that fail stop the run, and what was measured before is kept', async () => {
  const failed = { ok: false, httpStatus: 500, status: null, toolCalls: 0, models: [], reason: 'The route answered HTTP 500.' };
  const world = makeWorld({ questionsText: lines('A', 'B', 'C', 'D', 'E', 'F'), outcome: (i) => (i >= 1 && i <= 3 ? failed : undefined) });
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.equal(world.asks.length, 4, 'the fifth was not sent');
  assert.match(warned(world), /Stopped after 3 questions in a row that failed/);
  assert.deepEqual(result(world).questions.map((q) => q.id), ['q1']);
});

test('a route that refuses at the first question ends the run with its explanation, nothing is read and nothing is written', async () => {
  const world = makeWorld({ outcome: () => refusal(404) });
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.match(warned(world), /refused \(HTTP 404\)/);
  assert.equal(world.calls.filter((name) => name === 'agentRows').length, 1, 'the accelerator was read once before the question, and not after it');
  assert.equal(world.files.has(OUTPUT_FILE), false);
});

test('a route that refuses later keeps what was measured, says that the run stopped, and the result is partial', async () => {
  const world = makeWorld({ outcome: (i) => (i === 2 ? refusal(401) : undefined) });
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.equal(world.asks.length, 2, 'the refused question is not counted as sent');
  assert.deepEqual(result(world).questions.map((q) => q.id), ['q1', 'q2']);
  assert.match(warned(world), /refused \(HTTP 401\)/);
  assert.match(warned(world), /Stopped/);
});

test('a stop from the person (Ctrl+C) sends no more questions, but the rows of those that were asked are still read and written', async () => {
  const controller = new AbortController();
  const world = makeWorld({ questionsText: lines('A', 'B', 'C', 'D'), outcome: (i) => { if (i === 1) controller.abort(); return undefined; } });
  world.signal = controller.signal;
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.equal(world.asks.length, 2);
  assert.deepEqual(result(world).questions.map((q) => q.id), ['q1', 'q2']);
  assert.match(warned(world), /Stopped by you after 2 questions/);
});

test('nothing unexpected leaks: a failure in the run says what stopped it in one line and never a token', async () => {
  const world = makeWorld();
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const jwt = [part({ alg: 'none' }), part({ sub: 'someone' }), 'signaturesignature'].join('.');
  world.route.workloadBase = async () => { throw new Error(`boom Bearer ${jwt}`); };
  const done = await run(world);
  assert.equal(done.exitCode, 1);
  assert.match(warned(world), /stopped because of an unexpected error: boom/);
  assert.ok(!warned(world).includes(jwt) && !warned(world).includes(part({ sub: 'someone' })));
});

test('the stream of an agent that made no DAX tool call, or that made some and left no Query operation, is a warning: the zeros are not findings', async () => {
  const noTools = makeWorld({ toolCalls: 0, touched: [] });
  assert.equal((await run(noTools)).exitCode, 0, warned(noTools));
  assert.match(warned(noTools), /made no DAX tool call in any question, although it has semantic models.*askPBI\.tool\.execute.*zero because nothing was seen/s);

  // With the models of the agent unknown (its definition cannot be read) the same is said, without claiming that it has models.
  const unknown = makeWorld({ definition: 'unreadable', toolCalls: 0, touched: [] });
  assert.equal((await run(unknown)).exitCode, 0, warned(unknown));
  assert.match(warned(unknown), /made no DAX tool call in any question: either it answered without querying a model/);
  assert.doesNotMatch(warned(unknown), /although it has semantic models/);

  const noOperations = makeWorld({ touched: [] });
  assert.equal((await run(noOperations)).exitCode, 0, warned(noOperations));
  assert.match(warned(noOperations), /3 DAX tool calls but no Query operation was found on its models.*under about 16 ms.*the name of the operation has changed/s);

  const normal = makeWorld();
  await run(normal);
  assert.doesNotMatch(warned(normal), /no DAX tool call|no Query operation was found/);
});

test('a read of the accelerator that fails after the questions were sent is tried again, and when it keeps failing the run says when the questions ran and that nothing was written', async () => {
  const world = makeWorld();
  const read = world.events.agentRows;
  let calls = 0;
  world.events.agentRows = async (...args) => { if (world.asks.length > 0) calls += 1; if (world.asks.length > 0 && calls <= 2) throw new EventsError('The KQL database is busy (HTTP 429). Try again in a minute.'); return read(...args); };
  assert.equal((await run(world)).exitCode, 0, warned(world));
  assert.ok(calls >= 4, 'it failed twice, and then read until nothing changed');

  const stuck = makeWorld();
  stuck.events.agentRows = async () => { if (stuck.asks.length === 0) return []; throw new EventsError('The KQL database did not answer (ECONNRESET).'); };
  const done = await run(stuck);
  assert.equal(done.exitCode, 1);
  assert.match(warned(stuck), /could not be read after the questions were sent: The KQL database did not answer \(ECONNRESET\)\. The questions ran from 2026-12-08T09:03:07\.000Z to 2026-12-08T09:05:42\.000Z \(UTC\) and spent the agent's capacity, but nothing was written/);
  assert.equal(stuck.files.has(OUTPUT_FILE), false);
});

test('the object id of the signed-in person is the oid of the token, and nothing else of the token is used', () => {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = (claims) => `${part({ alg: 'none' })}.${part(claims)}.${'x'.repeat(10)}`;
  assert.equal(objectIdOf(token({ oid: IDS.me.toUpperCase(), upn: 'someone' })), IDS.me);
  assert.equal(objectIdOf(token({ upn: 'someone' })), undefined);
  assert.equal(objectIdOf(token({ oid: 'not a guid' })), undefined);
  assert.equal(objectIdOf('not a token'), undefined);
  assert.equal(objectIdOf(undefined), undefined);
});
