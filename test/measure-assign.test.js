import test from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_BEFORE_MS, TOLERANCE_MS, assignRows } from '../scripts/lib/measure-assign.mjs';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const ME = 'cccccccc-3333-4333-8333-333333333333';
const OTHER = 'dddddddd-4444-4444-8444-444444444444';
// Times are seconds from a minute that the capacity's accounting starts on: the minute windows of AI Query rows are whole minutes.
const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const S = (seconds) => T0 + Math.round(seconds * 1000);

const ask = (id, askedSeconds, answeredSeconds, models = [A], toolCalls = 1) => ({ id, askedMs: S(askedSeconds), answeredMs: S(answeredSeconds), models, toolCalls });
let serial = 0;
const aiRow = (startSeconds, cuMs, extra = {}) => ({ rowId: `ai-${++serial}`, startMs: S(startSeconds), durationMs: 60_000, cuMs, utilization: 'Background', identity: ME, ...extra });
const op = (startSeconds, cuMs, extra = {}) => ({ rowId: `op-${++serial}`, itemId: A, operationName: 'Query', startMs: S(startSeconds), durationMs: 20, cuMs, ...extra });
const assign = (input) => assignRows({ agentRows: [], modelOps: [], runModels: [A], me: ME, ...input });
const figures = (result) => result.questions.map((q) => [q.id, q.agentBillingRows, q.agentCuMs, q.daxQueries, q.daxCuMs]);

test('an AI Query row belongs to the question whose time its minute window overlaps, whatever order the rows come in and whenever they arrived', () => {
  const questions = [ask('q1', 50, 70), ask('q2', 190, 205)];
  const rows = [aiRow(0, 1000), aiRow(60, 2000), aiRow(180, 3000), aiRow(300, 5000)];
  const expected = [['q1', 2, 3000, 0, 0], ['q2', 1, 3000, 0, 0]];
  const result = assign({ questions, agentRows: rows });
  assert.deepEqual(figures(result), expected);
  assert.equal(result.diagnostics.agentRowsOutside, 1, 'the row of minute 5 belongs to no question');
  assert.deepEqual(figures(assign({ questions, agentRows: [...rows].reverse() })), expected);
});

test('the rows that a rule by arrival time counted twice are counted once: the late row of one question is not the early row of the next', () => {
  // Two questions 55 s apart, as the tool spaces them. The second one's last row sits in the minute after its own, because its call spans the boundary.
  const questions = [ask('q1', 86, 102), ask('q2', 157, 185)];
  const rows = [aiRow(60, 1000), aiRow(60, 2000), aiRow(60, 3000), aiRow(120, 4000), aiRow(120, 5000), aiRow(180, 6000)];
  const result = assign({ questions, agentRows: rows });
  assert.deepEqual(figures(result), [['q1', 3, 6000, 0, 0], ['q2', 3, 15_000, 0, 0]]);
  const total = result.questions.reduce((sum, q) => sum + q.agentCuMs, 0);
  assert.equal(total, 21_000, 'every row is counted once, and the total is the total of the rows');
  assert.equal(result.diagnostics.agentRowsOutside, 0);
});

test('a row in a minute that two questions share goes to the one it overlaps more, the earlier one on a tie, and it is still counted once', () => {
  // The first question ends a moment into the minute and the next starts at its end: 55 s between them.
  const shared = (answeredSeconds, askedSeconds) => assign({ questions: [ask('q1', -20, answeredSeconds), ask('q2', askedSeconds, askedSeconds + 17)], agentRows: [aiRow(0, 7000)] });
  const first = shared(3, 58);
  assert.deepEqual(figures(first), [['q1', 1, 7000, 0, 0], ['q2', 0, 0, 0, 0]], 'it overlaps the first question for 3 s and the second for 2 s');
  assert.equal(first.diagnostics.agentRowsAmbiguous, 1);
  assert.deepEqual(figures(shared(1, 56)), [['q1', 0, 0, 0, 0], ['q2', 1, 7000, 0, 0]], '1 s against 4 s');
  assert.deepEqual(figures(shared(2, 58)), [['q1', 1, 7000, 0, 0], ['q2', 0, 0, 0, 0]], 'a tie goes to the earlier question');
});

test('a row whose minute ends more than the tolerance before a question, or starts after it, is not that question’s; one that reaches into the tolerance is', () => {
  assert.equal(TOLERANCE_MS, 5000);
  const early = assign({ questions: [ask('q1', 70, 90)], agentRows: [aiRow(0, 100)] });
  assert.deepEqual(figures(early), [['q1', 0, 0, 0, 0]], 'the minute [0, 60) ended 10 s before the question');
  assert.equal(early.diagnostics.agentRowsOutside, 1);
  assert.deepEqual(figures(assign({ questions: [ask('q1', 62, 90)], agentRows: [aiRow(0, 100)] })), [['q1', 1, 100, 0, 0]], '2 s before, which the tolerance of 5 s covers');
  assert.deepEqual(figures(assign({ questions: [ask('q1', 70, 90)], agentRows: [aiRow(120, 100)] })), [['q1', 0, 0, 0, 0]], 'a minute that starts after the question ended');
});

test('only the rows of the signed-in user count when there are some: the rows of another identity in the same windows are somebody else using the agent', () => {
  const rows = [aiRow(0, 1000), aiRow(0, 4000, { identity: OTHER }), aiRow(60, 2000, { identity: ME.toUpperCase() })];
  const result = assign({ questions: [ask('q1', 50, 70)], agentRows: rows });
  assert.deepEqual(figures(result), [['q1', 2, 3000, 0, 0]], 'identities are compared whatever their letter case');
  assert.equal(result.diagnostics.agentRowsOtherIdentity, 1);
  assert.equal(result.diagnostics.identity, 'matched');
});

test('when no row carries the identity of the signed-in user, or that identity is not known, every row in the windows counts, and the result says it could not tell', () => {
  const rows = [aiRow(0, 1000, { identity: OTHER }), aiRow(60, 2000, { identity: OTHER })];
  const fallback = assign({ questions: [ask('q1', 50, 70)], agentRows: rows });
  assert.deepEqual(figures(fallback), [['q1', 2, 3000, 0, 0]]);
  assert.equal(fallback.diagnostics.identity, 'fallback');
  assert.equal(fallback.diagnostics.agentRowsOtherIdentity, 0);
  const unknown = assign({ questions: [ask('q1', 50, 70)], agentRows: rows, me: undefined });
  assert.deepEqual(figures(unknown), [['q1', 2, 3000, 0, 0]]);
  assert.equal(unknown.diagnostics.identity, 'unknown');
});

test('a row that was read twice is counted once, while two rows that look the same but have their own ids are two', () => {
  const same = op(20, 256);
  const twins = [op(20, 256, { startMs: S(20) }), op(20, 256, { startMs: S(20) })];
  const warm = op(-100, 100); // the model was not idle, so no operation is taken for a load
  const result = assign({ questions: [ask('q1', 10, 30)], modelOps: [warm, same, { ...same }, ...twins], agentRows: [aiRow(0, 500), { ...aiRow(0, 500), rowId: 'ai-dup' }, { ...aiRow(0, 500), rowId: 'ai-dup' }] });
  assert.equal(result.questions[0].daxQueries, 3, 'the same id twice is one, the two with their own ids are two');
  assert.equal(result.questions[0].agentBillingRows, 2);
  assert.equal(result.diagnostics.duplicateRows, 2);
});

test('the rows are Background only when every one of them is', () => {
  const questions = [ask('q1', 50, 70)];
  assert.equal(assign({ questions, agentRows: [aiRow(0, 1), aiRow(60, 1)] }).questions[0].background, true);
  assert.equal(assign({ questions, agentRows: [aiRow(0, 1), aiRow(60, 1, { utilization: 'Interactive' })] }).questions[0].background, false);
  assert.equal(assign({ questions, agentRows: [] }).questions[0].background, false, 'a question with no row is not Background of anything');
});

test('a Query operation belongs to the question in whose window it started, on a model that the question touched; the other operations are counted apart and counted nowhere', () => {
  const questions = [ask('q1', 10, 30, [A]), ask('q2', 100, 120, [A])];
  const result = assign({
    questions,
    runModels: [A, B],
    modelOps: [
      op(-100, 256), // before the run: history, which also shows that the model was not idle
      op(19.6, 496), // in the window
      op(33, 256), // 3 s after the answer: inside the tolerance
      op(36, 256), // 6 s after, between the questions: nobody's
      op(20, 256, { itemId: B }), // a model this question did not touch
      op(20, 999, { operationName: 'XMLA Read Operation' }), // a metadata read is not a DAX query
    ],
  });
  assert.deepEqual(figures(result), [['q1', 0, 0, 2, 752], ['q2', 0, 0, 0, 0]]);
  assert.equal(result.diagnostics.modelQueriesOutside, 2, 'the one between the questions and the one on the other model; history and metadata reads are not counted');
  assert.equal(result.diagnostics.modelQueriesRead, 5);
});

test('a question that made tool calls but names no model gets the operations of every model of the run, and one that made none gets none', () => {
  const named = ask('q1', 10, 30, [], 1);
  const quiet = ask('q2', 100, 120, [], 0);
  const result = assign({ questions: [named, quiet], runModels: [A, B], modelOps: [op(20, 100), op(20, 200, { itemId: B }), op(110, 300)] });
  assert.deepEqual(figures(result), [['q1', 0, 0, 2, 300], ['q2', 0, 0, 0, 0]]);
});

test('a question that ran many queries keeps them all: nothing is dropped from a burst', () => {
  const burst = Array.from({ length: 82 }, (_, i) => op(15 + i * 0.1, 256 + (i % 3) * 240));
  const result = assign({ questions: [ask('q1', 10, 30)], modelOps: [op(-120, 300), ...burst] });
  assert.equal(result.questions[0].daxQueries, 82);
  assert.equal(result.questions[0].daxCuMs, burst.reduce((sum, o) => sum + o.cuMs, 0));
});

// ---- the model that was idle ----
test('the first question on a model that was idle: its first operation is the service loading the model, and it is left out of the DAX figures and listed apart', () => {
  assert.equal(IDLE_BEFORE_MS, 600_000);
  const result = assign({ questions: [ask('q1', 100, 120)], modelOps: [op(108, 256), op(109, 1504)] });
  const [first] = result.questions;
  assert.equal(first.daxQueries, 1);
  assert.equal(first.daxCuMs, 1504);
  assert.equal(first.modelLoads, 1);
  assert.equal(first.modelLoadCuMs, 256);
  assert.equal(result.diagnostics.loadsLeftOut, 1);
});

test('a question that makes two queries on a warm model keeps both: a result that takes several operations is not a load', () => {
  const warm = op(-300, 496); // 5 minutes before the question started
  const result = assign({ questions: [ask('q1', 100, 120)], modelOps: [warm, op(108, 256), op(109, 1248)] });
  assert.equal(result.questions[0].daxQueries, 2);
  assert.equal(result.questions[0].daxCuMs, 1504);
  assert.equal(result.questions[0].modelLoads, 0);
});

test('a single operation on an idle model is kept as the query: it cannot be told from the query’s own, and nothing is split', () => {
  const result = assign({ questions: [ask('q1', 100, 120)], modelOps: [op(108, 14_000)] });
  assert.equal(result.questions[0].daxQueries, 1);
  assert.equal(result.questions[0].daxCuMs, 14_000);
  assert.equal(result.questions[0].modelLoads, 0);
});

test('only the first question on a model can have a load, and the idle test is made with what the model did before that question, by anyone', () => {
  const second = assign({ questions: [ask('q1', 100, 120), ask('q2', 200, 220)], modelOps: [op(108, 500), op(208, 256), op(209, 300)] });
  assert.deepEqual(second.questions.map((q) => [q.daxQueries, q.modelLoads]), [[1, 0], [2, 0]], 'the model was not idle at q2, and q1 was its first');

  const others = (secondsBefore) => assign({ questions: [ask('q1', 700, 720)], modelOps: [op(700 - secondsBefore, 100, { operationName: 'XMLA Read Operation' }), op(708, 256), op(709, 1504)] }).questions[0];
  assert.equal(others(540).modelLoads, 0, 'something happened on the model 9 minutes before: it was not idle');
  assert.equal(others(660).modelLoads, 1, 'the last thing was 11 minutes before: it was idle');
});

test('what the agent does on the model inside the question’s own window, such as reading its metadata, does not make the model busy beforehand', () => {
  const result = assign({ questions: [ask('q1', 100, 120)], modelOps: [op(103, 256, { operationName: 'XMLA Read Operation' }), op(108, 256), op(109, 1248)] });
  assert.deepEqual([result.questions[0].daxQueries, result.questions[0].modelLoads, result.questions[0].daxCuMs], [1, 1, 1248]);
});

test('each model is judged on its own, at the first question that has an operation on it', () => {
  const questions = [ask('q1', 100, 120, [A]), ask('q2', 300, 320, [B])];
  const modelOps = [op(-60, 100), op(108, 500), op(308, 256, { itemId: B }), op(309, 1504, { itemId: B })];
  const result = assign({ questions, runModels: [A, B], modelOps });
  assert.deepEqual(result.questions.map((q) => [q.daxQueries, q.daxCuMs, q.modelLoads, q.modelLoadCuMs]), [[1, 500, 0, 0], [1, 1504, 1, 256]]);
  assert.equal(result.diagnostics.loadCuMsLeftOut, 256);
});
