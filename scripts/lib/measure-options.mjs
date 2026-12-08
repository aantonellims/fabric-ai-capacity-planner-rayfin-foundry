// The options of scripts/measure-data-agent.mjs: read as they are typed, checked before anything is asked of anyone, and described by the help. Nothing here touches the network or a file.
// No option takes a secret: the sign-in is the one of the Azure CLI (az account get-access-token), and the questions are in a file, so they are not in a shell history either.
import { GUID } from './cli.mjs';
import { DATABASE_NAME, DEFAULT_DATABASE, QUERY_URI } from './capacity-events.mjs';

// The rows of two questions are told apart by the minute they were made in, and a minute is 60 s: the least that is left between the end of an answer and the next question is 55 s.
export const SPACING_MIN_SECONDS = 55;
export const SPACING_MAX_SECONDS = 3600;
export const DEFAULT_MAX_QUESTIONS = 30;
// A measurement is a sample, not a load test: every question spends the capacity of the agent.
export const MAX_QUESTIONS_CEILING = 100;
export const QUESTION_MAX_CHARS = 4000;

const FLAGS = new Set(['dry-run', 'allow-all-models', 'help']);
const VALUES = new Set(['workspace', 'agent', 'questions', 'events-uri', 'events-database', 'allowed-models', 'spacing-seconds', 'max-questions', 'output', 'stage']);
const camel = (key) => key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

export const HELP = `Usage: node scripts/measure-data-agent.mjs --workspace <name|id> --agent <name|id> --questions <file> --events-uri <url> --output <file.json>
                                      (--allowed-models <ids> | --allow-all-models) [options]

Measures what a question costs a Fabric data agent, in CU-seconds, from the capacity events of your own capacity. It asks the agent the questions of a file, one at a time and 55 seconds
apart, then reads from the Capacity Events accelerator what each one billed: the agent's AI Query rows and the DAX queries it ran on its semantic models. The result is a JSON file that
step 4 of the app can load, and a short table. It changes nothing in Fabric, and it spends the agent's own capacity: a run adds about as many times the mean cost you will measure as it
has questions. No question, answer, generated query or data value is printed or written: the table and the file name questions by number (q1, q2, ...).

The agent and the questions
  --workspace <name|id>          The workspace of the data agent, by its name (any letter case) or its id.
  --agent <name|id>              The data agent, by its name or its id.
  --questions <file>             A text file, one question per line (blank lines and lines that start with # are left out). They are your own questions: use what your people ask.
  --stage <draft|published>      The version of the agent to ask (default draft). Only draft has been tried.
  --max-questions <n>            The budget: the most questions a run may send (default ${DEFAULT_MAX_QUESTIONS}, at most ${MAX_QUESTIONS_CEILING}). A file with more is refused, never cut.
  --spacing-seconds <n>          Seconds between the end of an answer and the next question (default and least ${SPACING_MIN_SECONDS}): the rows of two questions need that long to be told apart.

What may be read
  --allowed-models <ids>         Comma-separated semantic model ids: the only models the agent may use. Like the deployment's, and checked before any question is sent.
  --allow-all-models             Ask whatever models the agent uses. One of the two is needed.

The accelerator (where the cost is read)
  --events-uri <url>             The query address of the "${DEFAULT_DATABASE}" KQL database of the Capacity Events accelerator, https://<name>.<zone>.kusto.fabric.microsoft.com.
  --events-database <name>       The database (default "${DEFAULT_DATABASE}").

Output
  --output <file.json>           Where the result is written. An existing file is never overwritten.
  --dry-run                      Check everything (the options, the questions, the models, the accelerator, the route), print the plan and the budget, and send nothing.
  --help                         This text.

You sign in with the Azure CLI (az login); the tool asks it for tokens (az account get-access-token) and nothing secret is typed or kept. You need Read on the agent and on its models, the right
to read the agent's definition (to see its models; Fabric gives it to people who can edit the agent), and Viewer on the accelerator's database.
`;

// Typed values: --max-questions and --spacing-seconds are numbers, and a word that is not one is refused here; whether the number is allowed is for optionProblems.
function number(key, text, whole) {
  if (!(whole ? /^\d+$/ : /^\d+(\.\d+)?$/).test(text.trim())) throw new Error(whole ? `--${key} must be a whole number, not "${text}".` : `--${key} must be a number, not "${text}".`);
  return Number(text);
}

export function parseArgs(argv) {
  const options = { eventsDatabase: DEFAULT_DATABASE, spacingSeconds: SPACING_MIN_SECONDS, maxQuestions: DEFAULT_MAX_QUESTIONS, stage: 'draft', allowAllModels: false, dryRun: false, help: false };
  const given = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (!FLAGS.has(key) && !VALUES.has(key)) throw new Error(`Unknown option: ${arg}`);
    if (given.has(key)) throw new Error(`${arg} was given twice.`);
    given.add(key);
    if (FLAGS.has(key)) { options[camel(key)] = true; continue; }
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    options[camel(key)] = key === 'spacing-seconds' ? number(key, value, false) : key === 'max-questions' ? number(key, value, true) : value;
  }
  return options;
}

const given = (value) => typeof value === 'string' && value.trim() !== '';
const NAME_OR_ID = /^[^\u0000-\u001f\u007f]{1,256}$/;

// What is wrong with the options, one sentence each. Checked before anything is asked of the cloud.
export function optionProblems(options) {
  if (options.help) return [];
  const problems = [];
  const needed = [['workspace', 'the workspace of the data agent (its name or its id)'], ['agent', 'the data agent (its name or its id)'], ['questions', 'a text file with one question per line'],
    ['eventsUri', 'the query address of the accelerator\'s KQL database'], ['output', 'the .json file the result is written to']];
  for (const [key, what] of needed) if (!given(options[key])) problems.push(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is needed: ${what}.`);
  if (given(options.workspace) && !NAME_OR_ID.test(options.workspace)) problems.push('--workspace must be the name or the id of the workspace (text without line breaks, at most 256 characters).');
  if (given(options.agent) && !NAME_OR_ID.test(options.agent)) problems.push('--agent must be the name or the id of the data agent (text without line breaks, at most 256 characters).');

  if (options.allowAllModels && options.allowedModels !== undefined) problems.push('Give --allowed-models or --allow-all-models, not both.');
  else if (!options.allowAllModels && options.allowedModels === undefined) problems.push('Say which models the agent may read: --allowed-models <ids> (semantic model ids, as in the deployment) or --allow-all-models.');
  if (options.allowedModels !== undefined && !options.allowedModels.split(',').every((id) => GUID.test(id.trim()))) problems.push('--allowed-models must be semantic model ids (GUIDs) separated by commas.');

  if (given(options.eventsUri) && !QUERY_URI.test(options.eventsUri)) problems.push(`--events-uri "${options.eventsUri}" is not the query address of a Fabric KQL database (https://<name>.<zone>.kusto.fabric.microsoft.com, nothing after it).`);
  if (!DATABASE_NAME.test(options.eventsDatabase)) problems.push(`--events-database "${options.eventsDatabase}" is not a database name (letters, digits, spaces, periods, hyphens and underscores).`);
  if (!(options.spacingSeconds >= SPACING_MIN_SECONDS && options.spacingSeconds <= SPACING_MAX_SECONDS)) {
    problems.push(`--spacing-seconds must be a number of at least ${SPACING_MIN_SECONDS} and at most ${SPACING_MAX_SECONDS} (the rows of two questions need ${SPACING_MIN_SECONDS} seconds to be told apart).`);
  }
  if (!(Number.isInteger(options.maxQuestions) && options.maxQuestions >= 1 && options.maxQuestions <= MAX_QUESTIONS_CEILING)) {
    problems.push(`--max-questions must be a whole number from 1 to ${MAX_QUESTIONS_CEILING}: a measurement is a sample, and every question spends the agent's capacity.`);
  }
  if (given(options.output) && !/\.json$/i.test(options.output)) problems.push('--output must be a file name that ends in .json.');
  if (!['draft', 'published'].includes(options.stage)) problems.push('--stage must be draft or published.');
  return problems;
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

// The questions of the file: its lines, in order, with blank lines and #-comments left out. Each gets an id, q1, q2, ...: nothing but the id is ever shown or written.
// More than `maxQuestions` is a problem, and the list is still complete, so that the caller can say how many there are.
export function parseQuestions(text, { maxQuestions }) {
  const questions = [];
  const problems = [];
  String(text).replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    if (line.length > QUESTION_MAX_CHARS) { problems.push(`The questions file: line ${index + 1} is longer than ${QUESTION_MAX_CHARS} characters.`); return; }
    if (CONTROL.test(line)) { problems.push(`The questions file: line ${index + 1} has a control character.`); return; }
    questions.push({ id: `q${questions.length + 1}`, text: line });
  });
  if (questions.length === 0 && problems.length === 0) problems.push('The questions file holds no question (blank lines and lines that start with # are left out).');
  if (questions.length > maxQuestions) {
    problems.push(`The questions file holds ${questions.length} questions, more than the budget of ${maxQuestions} (--max-questions). Nothing was sent: every question spends the agent's capacity, so the list is never cut for you.`);
  }
  return { questions, problems };
}
