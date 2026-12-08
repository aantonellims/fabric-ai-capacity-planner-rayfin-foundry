import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MAX_QUESTIONS, HELP, MAX_QUESTIONS_CEILING, QUESTION_MAX_CHARS, SPACING_MIN_SECONDS, optionProblems, parseArgs, parseQuestions } from '../scripts/lib/measure-options.mjs';

const MODEL = 'aaaaaaaa-1111-4111-8111-111111111111';
const URI = 'https://abc-123.z1.kusto.fabric.microsoft.com';
const base = ['--workspace', 'Sales', '--agent', 'Sales agent', '--questions', 'questions.txt', '--events-uri', URI, '--output', 'result.json'];
const parse = (...more) => parseArgs([...base, ...more]);

test('the options of a run: the agent, the questions, the accelerator and where the result goes, with the defaults of the brief', () => {
  const options = parse('--allow-all-models');
  assert.deepEqual(options, {
    workspace: 'Sales', agent: 'Sales agent', questions: 'questions.txt', eventsUri: URI, eventsDatabase: 'Capacity Utilization', output: 'result.json',
    allowAllModels: true, spacingSeconds: 55, maxQuestions: 30, stage: 'draft', dryRun: false, help: false,
  });
  assert.deepEqual([SPACING_MIN_SECONDS, DEFAULT_MAX_QUESTIONS, MAX_QUESTIONS_CEILING], [55, 30, 100]);
  assert.deepEqual(optionProblems(options), []);
});

test('every other option is read, in any order', () => {
  const options = parseArgs(['--dry-run', '--allowed-models', `${MODEL}, ${MODEL.toUpperCase()}`, '--max-questions', '12', '--spacing-seconds', '70.5', '--events-database', 'Other db', '--stage', 'published', ...base]);
  assert.deepEqual([options.dryRun, options.maxQuestions, options.spacingSeconds, options.eventsDatabase, options.stage, options.allowedModels], [true, 12, 70.5, 'Other db', 'published', `${MODEL}, ${MODEL.toUpperCase()}`]);
  assert.deepEqual(optionProblems(options), []);
  assert.equal(parseArgs(['--help']).help, true);
});

test('what is not an option is refused as it is typed: unknown options, missing values, loose words, repeats', () => {
  assert.throws(() => parse('--allow-all-models', '--token', 'x'), /Unknown option: --token/);
  assert.throws(() => parseArgs(['--workspace']), /Missing value for --workspace/);
  assert.throws(() => parseArgs(['--workspace', '--agent', 'x']), /Missing value for --workspace/);
  assert.throws(() => parse('--allow-all-models', 'true'), /Unexpected argument: true/);
  assert.throws(() => parse('--allow-all-models', '--agent', 'again'), /--agent was given twice/);
  assert.throws(() => parse('--dry-run', '--dry-run'), /--dry-run was given twice/);
  assert.throws(() => parse('--spacing-seconds', 'soon', '--allow-all-models'), /--spacing-seconds must be a number/);
  assert.throws(() => parse('--max-questions', '3.5', '--allow-all-models'), /--max-questions must be a whole number/);
});

test('a run needs the agent, the questions, the accelerator and an output file; --help needs nothing', () => {
  const problems = optionProblems(parseArgs(['--allow-all-models']));
  for (const option of ['--workspace', '--agent', '--questions', '--events-uri', '--output']) assert.ok(problems.some((p) => p.startsWith(`${option} is needed`)), option);
  assert.deepEqual(optionProblems(parseArgs(['--help'])), []);
});

test('the models are chosen on purpose: the ids that may be read, or all of them, and not both, and not neither', () => {
  assert.match(optionProblems(parse()).join('\n'), /Say which models the agent may read: --allowed-models <ids> .* or --allow-all-models/);
  assert.match(optionProblems(parse('--allow-all-models', '--allowed-models', MODEL)).join('\n'), /Give --allowed-models or --allow-all-models, not both/);
  assert.match(optionProblems(parse('--allowed-models', `${MODEL},not-an-id`)).join('\n'), /--allowed-models must be semantic model ids \(GUIDs\) separated by commas/);
  assert.match(optionProblems(parse('--allowed-models', '')).join('\n'), /--allowed-models must be semantic model ids/);
  assert.deepEqual(optionProblems(parse('--allowed-models', `${MODEL},${MODEL}`)), []);
});

test('the budget and the spacing are limits, not suggestions: at least 55 s between the questions, 1 to 100 questions', () => {
  assert.match(optionProblems(parse('--allow-all-models', '--spacing-seconds', '54.9')).join('\n'), /--spacing-seconds must be a number of at least 55/);
  assert.deepEqual(optionProblems(parse('--allow-all-models', '--spacing-seconds', '55')), []);
  assert.match(optionProblems(parse('--allow-all-models', '--spacing-seconds', '4000')).join('\n'), /--spacing-seconds must be a number of at least 55 and at most 3600/);
  assert.match(optionProblems(parse('--allow-all-models', '--max-questions', '0')).join('\n'), /--max-questions must be a whole number from 1 to 100/);
  assert.match(optionProblems(parse('--allow-all-models', '--max-questions', '101')).join('\n'), /--max-questions must be a whole number from 1 to 100/);
  assert.deepEqual(optionProblems(parse('--allow-all-models', '--max-questions', '100')), []);
});

test('the accelerator is named by the query address of a Fabric KQL database, which is where the sign-in goes, and by a database name; the output is a .json file; the stage is draft or published', () => {
  for (const uri of ['http://abc.kusto.fabric.microsoft.com', 'https://abc.kusto.windows.net', `${URI}/path`, 'https://evil.example/.kusto.fabric.microsoft.com']) {
    assert.match(optionProblems(parseArgs([...base.map((x) => (x === URI ? uri : x)), '--allow-all-models'])).join('\n'), /--events-uri .* is not the query address of a Fabric KQL database/, uri);
  }
  assert.match(optionProblems(parse('--allow-all-models', '--events-database', "bad'name")).join('\n'), /--events-database "bad'name" is not a database name/);
  assert.match(optionProblems(parseArgs([...base.map((x) => (x === 'result.json' ? 'result.txt' : x)), '--allow-all-models'])).join('\n'), /--output must be a file name that ends in \.json/);
  assert.match(optionProblems(parse('--allow-all-models', '--stage', 'sandbox')).join('\n'), /--stage must be draft or published/);
  assert.deepEqual(optionProblems(parseArgs([...base.map((x) => (x === URI ? `${URI}/` : x)), '--allow-all-models'])), []);
});

test('the workspace and the agent are a name or an id: text without control characters, of a sensible length', () => {
  const swap = (flag, value) => parseArgs([...base.flatMap((x, i) => (base[i - 1] === flag ? [value] : [x])), '--allow-all-models']);
  assert.match(optionProblems(swap('--workspace', 'two\nlines')).join('\n'), /--workspace must be the name or the id of the workspace/);
  assert.match(optionProblems(swap('--agent', 'x'.repeat(300))).join('\n'), /--agent must be the name or the id of the data agent/);
});

test('the help names every option, says the defaults and the limits, and says that nothing secret is typed', () => {
  for (const option of ['--workspace', '--agent', '--questions', '--events-uri', '--events-database', '--allowed-models', '--allow-all-models', '--spacing-seconds', '--max-questions', '--output', '--stage', '--dry-run', '--help']) {
    assert.ok(HELP.includes(option), option);
  }
  assert.match(HELP, /Capacity Utilization/);
  assert.match(HELP, /az account get-access-token|Azure CLI/);
  assert.match(HELP, /spends the agent's own capacity/i);
});

// ---- the questions file ----
test('the questions are the lines of the file, in order, with blank lines and #-comments left out, and each has an id and nothing else is ever shown of it', () => {
  const text = '\uFEFF# my questions\r\nWhat did we sell?\r\n\r\n   How many orders?   \n# skipped\nLast one\n';
  const { questions, problems } = parseQuestions(text, { maxQuestions: 30 });
  assert.deepEqual(problems, []);
  assert.deepEqual(questions, [{ id: 'q1', text: 'What did we sell?' }, { id: 'q2', text: 'How many orders?' }, { id: 'q3', text: 'Last one' }]);
});

test('a file with no question, a line that is too long, or a control character is refused with the number of its line', () => {
  assert.match(parseQuestions('\n# only a comment\n', { maxQuestions: 30 }).problems.join('\n'), /holds no question/);
  assert.match(parseQuestions(`ok\n${'x'.repeat(QUESTION_MAX_CHARS + 1)}\n`, { maxQuestions: 30 }).problems.join('\n'), new RegExp(`line 2 is longer than ${QUESTION_MAX_CHARS} characters`));
  assert.match(parseQuestions('ok\nbad\u0000line\n', { maxQuestions: 30 }).problems.join('\n'), /line 2 has a control character/);
});

test('more questions than the budget is refused, never cut: the file says how many it holds and what the budget is', () => {
  const many = Array.from({ length: 31 }, (_, i) => `question ${i + 1}`).join('\n');
  const { questions, problems } = parseQuestions(many, { maxQuestions: 30 });
  assert.match(problems.join('\n'), /holds 31 questions, more than the budget of 30 \(--max-questions\)/);
  assert.equal(questions.length, 31, 'the list is complete; the refusal is the caller’s');
  assert.deepEqual(parseQuestions(many, { maxQuestions: 31 }).problems, []);
});
