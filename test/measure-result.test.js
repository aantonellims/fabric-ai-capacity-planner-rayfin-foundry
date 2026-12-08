import test from 'node:test';
import assert from 'node:assert/strict';
import { EVENTS_SOURCE, LATENCY_ALLOWANCE_SECONDS, MAX_QUESTIONS_IN_FILE, SCHEMA, buildMeasurement, mean, median, percentile, validateMeasurement } from '../scripts/lib/measure-result.mjs';

const AGENT = { workspaceId: '11111111-1111-4111-8111-111111111111', agentId: '22222222-2222-4222-8222-222222222222', name: 'Sales agent' };
const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const question = (n, extra = {}) => ({
  id: `q${n}`, askedMs: T0 + n * 120_000, answeredMs: T0 + n * 120_000 + 15_000, agentCuMs: 1_000_000 + n * 1000, agentBillingRows: 3, background: true, daxQueries: 1, daxCuMs: 496, toolCalls: 1, ...extra,
});
const build = (questions, more = {}) => buildMeasurement({ measuredAtMs: T0 + 3_600_000, agent: AGENT, questions, ...more });
const valid = () => JSON.parse(JSON.stringify(build([1, 2, 3].map((n) => question(n)))));
const errorsAfter = (change) => {
  const json = valid();
  change(json);
  return validateMeasurement(json).errors;
};

test('the statistics: mean, median (the middle value or the mean of the two middle ones), P95 between the closest ranks, and nothing is sorted in place', () => {
  const ten = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
  assert.equal(mean(ten), 5.5);
  assert.equal(median(ten), 5.5);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(percentile(ten, 0.95), 9.55, 'index 8.55 of 0..9: the 10th value weighs 0.55 and the 9th 0.45');
  assert.equal(percentile([7], 0.95), 7);
  assert.equal(percentile([1, 3], 0.95), 2.9);
  assert.equal(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 0.95), 19.05);
  assert.deepEqual(ten, [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  assert.ok(Number.isNaN(mean([])) && Number.isNaN(median([])) && Number.isNaN(percentile([], 0.95)));
});

test('a question is built in CU-seconds from the integer CU-milliseconds of its rows, and its total is the agent plus the DAX', () => {
  const result = build([question(1, { agentCuMs: 1_234_567, daxCuMs: 496 })]);
  const [first] = result.questions;
  assert.equal(first.agentCuSeconds, 1234.567);
  assert.equal(first.daxCuSeconds, 0.496);
  assert.equal(first.totalCuSeconds, 1235.063);
  assert.equal(first.askedAt, '2026-12-08T10:02:00.000Z');
  assert.equal(first.answeredAt, '2026-12-08T10:02:15.000Z');
  assert.equal(result.measuredAt, '2026-12-08T11:00:00Z');
});

test('the summary is over the totals of the questions (n, mean, median, P95, maximum) and gives the means of the DAX queries, DAX CU-seconds, tool calls and billing rows', () => {
  const questions = [1, 2, 3, 4].map((n) => question(n, { agentCuMs: n * 1_000_000, daxCuMs: n * 1000, daxQueries: n, toolCalls: n % 2, agentBillingRows: n + 1 }));
  assert.deepEqual(build(questions).summary, {
    questions: 4,
    meanCuSeconds: 2502.5, // totals 1001, 2002, 3003 and 4004
    medianCuSeconds: 2502.5,
    p95CuSeconds: 3853.85, // 3003 + 0.85 * (4004 - 3003)
    maxCuSeconds: 4004,
    meanDaxQueries: 2.5,
    meanDaxCuSeconds: 2.5,
    meanToolCalls: 0.5,
    meanBillingRows: 3.5,
  });
});

test('the file has exactly the field names of the contract with the app, and no others when nothing special happened', () => {
  const result = build([question(1)]);
  assert.equal(result.schema, SCHEMA);
  assert.equal(SCHEMA, 'ai-capacity-planner/data-agent-measurement/1');
  assert.deepEqual(Object.keys(result), ['schema', 'measuredAt', 'agent', 'events', 'questions', 'summary']);
  assert.deepEqual(result.agent, AGENT);
  assert.deepEqual(result.events, { source: 'capacity events (accelerator)', latencyAllowanceSeconds: 75 });
  assert.equal(EVENTS_SOURCE, 'capacity events (accelerator)');
  assert.equal(LATENCY_ALLOWANCE_SECONDS, 75);
  assert.deepEqual(Object.keys(result.questions[0]), ['id', 'askedAt', 'answeredAt', 'agentCuSeconds', 'agentBillingRows', 'background', 'daxQueries', 'daxCuSeconds', 'totalCuSeconds', 'toolCalls']);
  assert.deepEqual(Object.keys(result.summary), ['questions', 'meanCuSeconds', 'medianCuSeconds', 'p95CuSeconds', 'maxCuSeconds', 'meanDaxQueries', 'meanDaxCuSeconds', 'meanToolCalls', 'meanBillingRows']);
});

test('two optional fields exist and only when they apply: the model load that was left out of a question, and a clock offset of a second or more that was corrected', () => {
  const plain = build([question(1), question(2, { modelLoads: 0, modelLoadCuMs: 0 })], { clockOffsetMs: 400 });
  assert.equal('modelLoads' in plain.questions[1], false);
  assert.equal('clockOffsetMs' in plain.events, false);
  const special = build([question(1, { modelLoads: 1, modelLoadCuMs: 14_000 })], { clockOffsetMs: -2500 });
  assert.equal(special.questions[0].modelLoads, 1);
  assert.equal(special.questions[0].modelLoadCuSeconds, 14);
  assert.equal(special.events.clockOffsetMs, -2500);
  assert.equal(special.questions[0].totalCuSeconds, 1001.496, 'the load is not part of the total');
  assert.deepEqual(validateMeasurement(JSON.parse(JSON.stringify(special))).errors, []);
});

test('what the tool builds passes the validator, also after a trip through JSON', () => {
  assert.deepEqual(validateMeasurement(valid()), { ok: true, errors: [] });
  assert.equal(validateMeasurement(build([question(1)])).ok, true);
});

test('the validator names what is wrong, all of it at once, and keeps to the field names of the contract', () => {
  assert.match(errorsAfter((json) => { json.schema = 'ai-capacity-planner/data-agent-measurement/2'; }).join('\n'), /schema must be "ai-capacity-planner\/data-agent-measurement\/1"/);
  assert.match(errorsAfter((json) => { delete json.agent; }).join('\n'), /agent must be an object/);
  assert.match(errorsAfter((json) => { json.agent.agentId = 'not-an-id'; }).join('\n'), /agent\.agentId must be a GUID/);
  assert.match(errorsAfter((json) => { json.agent.name = ''; }).join('\n'), /agent\.name must be text/);
  assert.match(errorsAfter((json) => { json.measuredAt = 'yesterday'; }).join('\n'), /measuredAt must be a UTC moment/);
  assert.match(errorsAfter((json) => { json.events.latencyAllowanceSeconds = -1; }).join('\n'), /events\.latencyAllowanceSeconds must be a number of at least 0/);
  assert.match(errorsAfter((json) => { json.events = null; }).join('\n'), /events must be an object/);
  assert.match(errorsAfter((json) => { json.questions = []; }).join('\n'), /questions must hold at least one question/);
  assert.match(errorsAfter((json) => { json.questions = Array.from({ length: MAX_QUESTIONS_IN_FILE + 1 }, (_, i) => ({ ...json.questions[0], id: `q${i + 1}` })); }).join('\n'), new RegExp(`questions must hold at most ${MAX_QUESTIONS_IN_FILE}`));
  assert.match(errorsAfter((json) => { json.questions[0].agentCuSeconds = -1; }).join('\n'), /questions\[0\]\.agentCuSeconds must be a number of at least 0/);
  assert.match(errorsAfter((json) => { json.questions[1].daxCuSeconds = Number.NaN; }).join('\n'), /questions\[1\]\.daxCuSeconds must be a number of at least 0/);
  assert.match(errorsAfter((json) => { json.questions[1].agentBillingRows = 1.5; }).join('\n'), /questions\[1\]\.agentBillingRows must be a whole number of at least 0/);
  assert.match(errorsAfter((json) => { json.questions[2].daxQueries = '1'; }).join('\n'), /questions\[2\]\.daxQueries must be a whole number/);
  assert.match(errorsAfter((json) => { json.questions[0].toolCalls = -1; }).join('\n'), /questions\[0\]\.toolCalls must be a whole number/);
  assert.match(errorsAfter((json) => { json.questions[0].background = 'yes'; }).join('\n'), /questions\[0\]\.background must be true or false/);
  assert.match(errorsAfter((json) => { json.questions[0].totalCuSeconds += 1; }).join('\n'), /questions\[0\]\.totalCuSeconds must be the agent plus the DAX/);
  assert.match(errorsAfter((json) => { json.questions[0].askedAt = 'soon'; }).join('\n'), /questions\[0\]\.askedAt must be a UTC moment/);
  assert.match(errorsAfter((json) => { json.questions[0].answeredAt = '2026-12-08T09:00:00.000Z'; }).join('\n'), /questions\[0\]\.answeredAt must not be before askedAt/);
  assert.match(errorsAfter((json) => { json.questions[1].id = json.questions[0].id; }).join('\n'), /questions\[1\]\.id "q1" is used twice/);
  assert.match(errorsAfter((json) => { json.questions[0].id = ''; }).join('\n'), /questions\[0\]\.id must be text/);
  assert.match(errorsAfter((json) => { json.summary.questions = 5; }).join('\n'), /summary\.questions is 5 but the file holds 3 questions/);
  for (const field of ['meanCuSeconds', 'medianCuSeconds', 'p95CuSeconds', 'maxCuSeconds', 'meanDaxQueries', 'meanDaxCuSeconds', 'meanToolCalls', 'meanBillingRows']) {
    assert.match(errorsAfter((json) => { json.summary[field] += 5; }).join('\n'), new RegExp(`summary\\.${field} is .* but the questions give`), field);
  }
  assert.match(errorsAfter((json) => { delete json.summary.maxCuSeconds; }).join('\n'), /summary\.maxCuSeconds must be a number of at least 0/);
  assert.equal(errorsAfter((json) => { json.questions[0].agentCuSeconds = -1; json.summary = null; json.schema = 'x'; }).length >= 3, true, 'every problem is listed, not only the first');
  for (const bad of [null, undefined, [], 'text', 7]) assert.deepEqual(validateMeasurement(bad), { ok: false, errors: ['The measurement must be an object.'] });
});

test('a reader may ignore what it does not know: fields that a later version adds do not make a file invalid, and the rounding of three decimals is allowed for', () => {
  assert.deepEqual(errorsAfter((json) => { json.note = 'later'; json.questions[0].extra = 1; json.events.more = true; json.summary.extra = 2; }), []);
  assert.deepEqual(errorsAfter((json) => { json.summary.meanCuSeconds += 0.0009; json.questions[0].totalCuSeconds += 0.001; }), []);
  assert.deepEqual(errorsAfter((json) => { json.measuredAt = '2026-12-08T11:00:00.250Z'; }), []);
});

test('a file that holds objects in place of text is refused, not thrown at: the validator reads what the app reads', () => {
  for (const field of ['workspaceId', 'agentId']) {
    const hostile = { toString: 1 };
    const errors = errorsAfter((json) => { json.agent[field] = hostile; });
    assert.match(errors.join('\n'), new RegExp(`agent\\.${field} must be a GUID`));
  }
  assert.match(errorsAfter((json) => { json.agent.name = { toString: 1 }; }).join('\n'), /agent\.name must be text/);
});
