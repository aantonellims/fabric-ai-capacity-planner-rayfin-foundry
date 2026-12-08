// How recent FUAM's data is for the capacities the app will serve, read as the person who deploys, before anything is created. The app reads FUAM's newest reading of a capacity the same
// way (packages/frontend/src/lib/advisor/baseline/queries.ts) and judges its age with the same thresholds (lib/flow/fuam.ts and lib/advisor/baseline/aggregate.ts); test/contracts.test.js
// fails when the thresholds or the query here differ from the app's. Nothing here fails a check: a reading that is old or that could not be made is a warning, with what to do.
import { GUID } from './validate.mjs';
import { FUAM_REFRESH_PIPELINE, findRefreshPipeline } from './fuam.mjs';

// A reading up to this many hours old is up to date; one older than STALE_AFTER_HOURS is stale (the app then ends its window at the newest reading).
export const FRESH_WITHIN_HOURS = 6;
export const STALE_AFTER_HOURS = 48;
export const FUAM_TABLE = 'capacity_metrics_by_timepoint';
export const POWER_BI_RESOURCE = 'https://analysis.windows.net/powerbi/api';
export const PIPELINE_PARAMETERS = ['metric_workspace', 'metric_dataset'];
// Capacities whose data is read: one query each, so a very long list is cut (the rest is said).
const MAX_CAPACITIES = 8;
const TIMEPOINT_MS = 30_000;
const HOUR_MS = 3_600_000;
const LABEL = 'FUAM data';
const PIPELINE_LABEL = 'FUAM pipeline';

const check = (id, label, status, detail, fix) => ({ id, label, status, detail, ...(fix ? { fix } : {}) });
const quoted = (text) => `"${String(text).replace(/"/g, '""')}"`;
const oneLine = (text, limit = 200) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

// FUAM keeps capacity ids in upper case, in a column that compares text with its case: both spellings are asked for, as the app does.
const spellings = (id) => `{ ${[...new Set([String(id).toUpperCase(), String(id).toLowerCase()])].map(quoted).join(', ')} }`;

// The query of the app, text for text: the newest timepoint stored for one capacity, one row `[newest]`, blank when there is none.
export const newestTimepointQuery = (capacityId) => [
  'EVALUATE', 'ROW(', '  "newest",', `  CALCULATE(MAX(${FUAM_TABLE}[TimePoint]), ${FUAM_TABLE}[CapacityId] IN ${spellings(capacityId)})`, ')',
].join('\n');

// The newest timepoint of any capacity, for a deployment that does not name the models the app may read (--allow-all-models): the app then serves whichever capacity a model is on.
export const newestAnyTimepointQuery = () => ['EVALUATE', 'ROW(', '  "newest",', `  MAX(${FUAM_TABLE}[TimePoint])`, ')'].join('\n');

export const ageVerdict = (hours) => (hours <= FRESH_WITHIN_HOURS ? 'fresh' : hours > STALE_AFTER_HOURS ? 'stale' : 'recent');

// The words of the app for an age: whole hours, and days from 72 hours.
export function describeAge(hours) {
  if (hours >= 72) return `${Math.round(hours / 24)} days`;
  if (hours < 1) return 'under an hour';
  const whole = Math.round(hours);
  return `${whole} ${whole === 1 ? 'hour' : 'hours'}`;
}

const whenText = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// A date-time as milliseconds. The models answer without a zone, and FUAM stores UTC; a value with a zone keeps it.
export function toTimeMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 1e11 ? value : null;
  if (typeof value !== 'string') return null;
  let text = value.trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  if (text === '') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) text += 'T00:00:00';
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) text += 'Z';
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

const fieldName = (key) => {
  const open = key.lastIndexOf('[');
  const close = key.lastIndexOf(']');
  return (open >= 0 && close > open ? key.slice(open + 1, close) : key).trim().toLowerCase();
};

// The reason a query failed, from the error the Power BI API gives (in the answer of a failed request, HTTP 400, or inside a result): the engine's own message when there is one.
const reasonOf = (error) => {
  const details = error?.['pbi.error']?.details;
  const engine = Array.isArray(details) ? details.find((entry) => entry?.code === 'DetailsMessage')?.detail?.value : undefined;
  return oneLine([engine, error?.message, error?.code].find((text) => typeof text === 'string' && text.trim()) ?? 'no reason given');
};
const QUERY_FAILED = 'The model answered with an error: open FUAM_Core_SM in Fabric and check that its data source can be read, then run the check again.';

// What the Power BI REST API said to a query of one row: { newestMs } (null when FUAM holds no reading), or { problem } when the query itself failed.
export function newestOf(body) {
  const result = body?.results?.[0];
  if (result?.error) return { problem: `the query failed: ${reasonOf(result.error)}` };
  const row = result?.tables?.[0]?.rows?.[0];
  if (!row || typeof row !== 'object') return { newestMs: null };
  const key = Object.keys(row).find((name) => fieldName(name) === 'newest');
  const ms = key === undefined ? null : toTimeMs(row[key]);
  return { newestMs: ms === null ? null : Math.floor(ms / TIMEPOINT_MS) * TIMEPOINT_MS };
}

// Datasets - Execute Queries In Group, as the signed-in account. `token` is for the Power BI API (POWER_BI_RESOURCE). The answer is { status, json }.
export async function executeQuery({ workspaceId, modelId, dax, token, request = fetch, timeoutMs = 90_000 }) {
  const response = await request(`https://api.powerbi.com/v1.0/myorg/groups/${workspaceId}/datasets/${modelId}/executeQueries`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ queries: [{ query: dax }], serializerSettings: { includeNulls: true } }), signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, json };
}

// The tenant setting that opens the Execute Queries REST API: its title was "Dataset Execute Queries REST API" and is "Semantic Model Execute Queries REST API" (settingName DatasetExecuteQueries).
const EXECUTE_QUERIES_SETTING = 'the tenant setting "Semantic Model Execute Queries REST API" (earlier "Dataset Execute Queries REST API") has to be on (Fabric admin portal, Tenant settings, Integration settings)';
const NEEDS_BUILD = `This account cannot run a query on the model with the Power BI REST API. It needs the Build permission on FUAM_Core_SM (read access alone is not enough), and ${EXECUTE_QUERIES_SETTING}.`;
// The API gives the same 404 ("you cannot query the dataset by using the REST API because the dataset was not found or you do not have permission") for a model that it does not find and for an
// account that has Read on it without Build: measured with an account that was a Viewer of the workspace with the right Read on the model (404) and then with Build (200).
const NOT_FOUND_OR_NO_BUILD = `The Power BI API answers 404 both for a model it does not find and for an account that can read the model but not query it: Read alone gets the same 404, Build gets the answer. Ask the owner of FUAM_Core_SM for the Build permission on it (its Manage permissions page), and check that ${EXECUTE_QUERIES_SETTING}. If the account does have Build, check that the workspace and the model are the ones this line names. Then run the check again.`;

// What was asked of the Power BI API and could not be answered: { problem, fix }. A query that the engine refuses (a DAX error) is an HTTP 400 with the engine's message.
function refusal(status, body) {
  const said = oneLine(body?.error?.message ?? body?.error?.code ?? (typeof body === 'string' ? body : ''), 160);
  if (status === 401 || status === 403) return { problem: `the Power BI API turned this account away (HTTP ${status})`, fix: NEEDS_BUILD };
  if (status === 404) return { problem: 'the Power BI API does not find the model for this account, or this account has no right to query it (HTTP 404)', fix: NOT_FOUND_OR_NO_BUILD };
  if (status === 400) return { problem: `the query failed: ${body?.error ? reasonOf(body.error) : said || 'no reason given'}`, fix: QUERY_FAILED };
  return { problem: `the Power BI API answered HTTP ${status}${said ? ` (${said})` : ''}`, fix: 'Run the check again in a minute.' };
}

// One capacity's newest reading, or why it could not be had: { newestMs } | { problem, fix }.
export async function readNewest({ execute, fuam, capacityId }) {
  let answer;
  try {
    answer = await execute({ workspaceId: fuam.workspaceId, modelId: fuam.modelId, dax: capacityId ? newestTimepointQuery(capacityId) : newestAnyTimepointQuery() });
  } catch (error) {
    if (error?.code === 'NO_TOKEN') return { problem: 'no token for the Power BI API can be issued for this sign-in', fix: 'Sign in again with the account that uses Fabric: az login' };
    return { problem: `the Power BI API did not answer (${error?.cause?.code ?? error?.message ?? error})`, fix: 'Run the check again in a minute.' };
  }
  if (answer.status !== 200) return refusal(answer.status, answer.json);
  const read = newestOf(answer.json);
  return read.problem ? { problem: read.problem, fix: QUERY_FAILED } : read;
}

// ---------- the pipeline that refreshes FUAM ----------
const NIL_OR_UNIFORM = /^([0-9a-f])\1{7}-\1{4}-\1{4}-\1{4}-\1{12}$/i;

// What a default of the pipeline's parameters says, when it should be the id of a workspace or of a semantic model: undefined when nothing is wrong with the text.
export function placeholderProblem(value) {
  const text = String(value ?? '').trim();
  if (!GUID.test(text)) return text ? `${quoted(text)} is not an id` : 'is blank';
  return NIL_OR_UNIFORM.test(text) ? `${text} is a placeholder, not an id` : undefined;
}

// The default values of the two parameters of FUAM's pipeline, from the definition that Get Item Definition answers: { name: value }. undefined when it has no such parameter.
export function pipelineParameters(definition) {
  const part = (definition?.definition?.parts ?? []).find((entry) => /(^|\/)pipeline-content\.json$/i.test(String(entry?.path)));
  if (!part?.payload) return undefined;
  let content;
  try { content = JSON.parse(Buffer.from(String(part.payload), 'base64').toString('utf8')); } catch { return undefined; }
  const declared = content?.properties?.parameters ?? content?.parameters;
  if (!declared || typeof declared !== 'object') return undefined;
  const found = {};
  for (const [name, parameter] of Object.entries(declared)) {
    if (PIPELINE_PARAMETERS.includes(name.toLowerCase())) found[name.toLowerCase()] = parameter?.defaultValue;
  }
  return found;
}

// The runs of the pipeline as Job Scheduler lists them, newest first: when each started, how it ended, who started it.
export function summarizeRuns(instances) {
  const runs = (Array.isArray(instances) ? instances : []).filter((run) => run && typeof run === 'object').map((run) => ({
    status: String(run.status ?? ''), invokeType: String(run.invokeType ?? ''), startedMs: toTimeMs(run.startTimeUtc), endedMs: toTimeMs(run.endTimeUtc),
    reason: oneLine(run.failureReason?.message ?? run.failureReason?.errorCode ?? '', 160),
  })).filter((run) => run.startedMs !== null).sort((a, b) => b.startedMs - a.startedMs);
  return { count: runs.length, last: runs[0], lastCompleted: runs.find((run) => run.status === 'Completed'), scheduled: runs.some((run) => run.invokeType === 'Scheduled') };
}

const minutes = (run) => (run.endedMs !== null && run.endedMs >= run.startedMs ? ` (took ${Math.max(1, Math.round((run.endedMs - run.startedMs) / 60_000))} min)` : '');
const answered = (status) => (status ? `HTTP ${status}` : 'no answer');

async function listRuns(request, workspaceId, pipelineId) {
  const all = [];
  let continuation;
  for (let page = 0; page < 2; page++) {
    const answer = await request('GET', `/workspaces/${workspaceId}/items/${pipelineId}/jobs/instances${continuation ? `?continuationToken=${encodeURIComponent(continuation)}` : ''}`);
    if (answer.status !== 200 || !Array.isArray(answer.json?.value)) return { status: answer.status };
    all.push(...answer.json.value);
    continuation = answer.json.continuationToken;
    if (!continuation) break;
  }
  return { instances: all };
}

// Get Item Definition: it answers at once or starts an operation that is asked about until it is done (at most about a minute).
async function readDefinition(request, workspaceId, pipelineId, pause) {
  let answer = await request('POST', `/workspaces/${workspaceId}/items/${pipelineId}/getDefinition`);
  if (answer.status === 202 && answer.operationId) {
    const operation = answer.operationId;
    const wait = Math.min(10, Number(answer.retryAfter) || 2) * 1000;
    answer = undefined;
    for (let asked = 0; asked < 12 && !answer; asked++) {
      await pause(wait);
      const state = await request('GET', `/operations/${operation}`);
      if (state.status !== 200 || ['Failed', 'Undefined'].includes(state.json?.status)) return { status: state.status === 200 ? 500 : state.status };
      if (state.json?.status === 'Succeeded') answer = await request('GET', `/operations/${operation}/result`);
    }
    if (!answer) return { status: 408 };
  }
  return answer.status === 200 ? { definition: answer.json } : { status: answer.status };
}

// What can be told about FUAM's refresh pipeline with this account: where it is, how its last runs ended and who started them, and what its two parameters default to. Each read can be refused:
// a refusal is said with the right that is missing, and nothing is thrown.
export async function readPipeline({ fuam, request, pause = async () => {} }) {
  let pipelineId;
  try { pipelineId = await findRefreshPipeline(fuam.workspaceId, request); } catch { pipelineId = undefined; }
  if (!pipelineId) return { found: false };
  const story = { found: true, id: pipelineId };
  try {
    const runs = await listRuns(request, fuam.workspaceId, pipelineId);
    story.runs = runs.instances ? summarizeRuns(runs.instances) : { refused: runs.status };
  } catch (error) { story.runs = { refused: 0, why: error?.message }; }
  try {
    const read = await readDefinition(request, fuam.workspaceId, pipelineId, pause);
    story.parameters = read.definition ? pipelineParameters(read.definition) ?? {} : { refused: read.status };
    story.parametersRead = Boolean(read.definition);
  } catch (error) { story.parameters = { refused: 0, why: error?.message }; story.parametersRead = false; }
  return story;
}

// Whether the id a parameter holds names something this account can read: a workspace, and a semantic model in it. A placeholder that looks like an id names nothing.
async function namesSomething({ workspaceValue, datasetValue, request }) {
  const problems = [];
  let workspaceReadable = false;
  if (workspaceValue && !placeholderProblem(workspaceValue)) {
    workspaceReadable = (await request('GET', `/workspaces/${workspaceValue}`).catch(() => ({ status: 0 }))).status === 200;
    if (!workspaceReadable) problems.push(`its default for metric_workspace (${workspaceValue}) is not a workspace that this account can read (a placeholder looks the same, and so does a workspace that this account has no role in)`);
  }
  if (datasetValue && !placeholderProblem(datasetValue) && workspaceReadable) {
    const item = await request('GET', `/workspaces/${workspaceValue}/items/${datasetValue}`).catch(() => ({ status: 0 }));
    if (item.status !== 200 || item.json?.type !== 'SemanticModel') problems.push(`its default for metric_dataset (${datasetValue}) is not a semantic model that this account can read in that workspace`);
  }
  return problems;
}

// The line about the pipeline: what is known of it, and what to do about what looks wrong. warn when something does or when it could not be read; ok when it ran and nothing looks wrong.
export async function pipelineCheck({ fuam, story, request }) {
  const name = `${FUAM_REFRESH_PIPELINE} in "${fuam.workspaceName ?? fuam.workspaceId}"`;
  if (!story.found) {
    return check('fuam-pipeline', PIPELINE_LABEL, 'warn', `no pipeline called ${FUAM_REFRESH_PIPELINE} is listed in the workspace of FUAM for this account`,
      `FUAM's pipelines have to be deployed in the workspace you named, and this account needs a role in it to see them. Without that pipeline nothing loads the capacity readings the app reads.`);
  }
  const facts = [];
  const problems = [];
  const unread = [];
  let flagged = false;
  const runs = story.runs;
  if (runs.refused !== undefined) {
    unread.push(`its runs (${answered(runs.refused)}: listing them needs read access to the pipeline)`);
  } else if (!runs.count) {
    facts.push('it has never run (no run is listed)');
    problems.push('Nothing has run it yet.');
  } else {
    const { last, lastCompleted } = runs;
    if (last.status === 'Completed') facts.push(`last run Completed on ${whenText(last.startedMs)}${minutes(last)}`);
    else if (last.status === 'InProgress' || last.status === 'NotStarted') facts.push(`a run is under way (started ${whenText(last.startedMs)})`);
    else {
      facts.push(`last run ${last.status} on ${whenText(last.startedMs)}${last.reason ? `: ${last.reason}` : ''}`);
      facts.push(lastCompleted ? `the last one that completed started on ${whenText(lastCompleted.startedMs)}` : `none of its ${runs.count} listed runs completed`);
      problems.push('Its last run did not complete: look at that run in the pipeline\'s monitoring page before running it again.');
    }
    if (!runs.scheduled) {
      facts.push('none of its listed runs was started by a schedule');
      problems.push('Nothing runs it by itself: add a schedule to it.');
    }
  }
  if (story.parameters?.refused !== undefined) {
    unread.push(`its parameters (${answered(story.parameters.refused)}: reading the definition needs read and write access to the pipeline, for example the Contributor role in the workspace)`);
  } else if (story.parametersRead) {
    const parameters = story.parameters ?? {};
    for (const parameter of PIPELINE_PARAMETERS) {
      if (!(parameter in parameters)) continue;
      const problem = placeholderProblem(parameters[parameter]);
      if (problem) {
        facts.push(`its default for ${parameter} ${problem}`);
        problems.push(`Set ${parameter} when you run it (or in the pipeline's parameters): it has to be the id of the ${parameter === 'metric_workspace' ? 'workspace' : 'semantic model'} of the Capacity Metrics app.`);
      }
    }
    for (const problem of await namesSomething({ workspaceValue: parameters.metric_workspace, datasetValue: parameters.metric_dataset, request })) {
      facts.push(problem);
      flagged = true;
    }
  }
  if (unread.length) facts.push(`could not be read: ${unread.join('; ')}`);
  const status = problems.length || unread.length || flagged ? 'warn' : 'ok';
  return check('fuam-pipeline', PIPELINE_LABEL, status, `${name}: ${facts.length ? facts.join('; ') : 'nothing to report'}`, problems.length ? problems.join(' ') : undefined);
}

// ---------- the check ----------
const subject = (target) => (target ? `the capacity ${target.name ? quoted(target.name) : target.id}` : 'FUAM (any capacity)');
const refreshAdvice = (fuam) => `Run ${FUAM_REFRESH_PIPELINE} in the FUAM workspace${fuam.workspaceName ? ` "${fuam.workspaceName}"` : ''} with its two parameters, metric_workspace and metric_dataset, set to the workspace and the semantic model of the Capacity Metrics app, keep the capacity running during the run, and schedule the pipeline so that the data stays recent.`;

// One line for each capacity the app will serve (the capacities of the models it may read; with none known, FUAM's newest reading of any capacity), and, when some data is older than the app
// calls up to date, one about the pipeline that loads it. `fuam` is { workspaceId, workspaceName, modelId, modelName }; `capacities` is [{ id, name? }]; `execute` runs one DAX query
// ({ workspaceId, modelId, dax } -> { status, json }); `request` is the Fabric REST API.
export async function checkFuamFreshness({ fuam, capacities = [], execute, request, now = Date.now(), pause = async () => {}, progress = () => {} }) {
  const distinct = [...new Map(capacities.filter((capacity) => capacity?.id).map((capacity) => [String(capacity.id).toLowerCase(), { ...capacity, id: String(capacity.id).toLowerCase() }])).values()];
  const targets = distinct.length ? distinct.slice(0, MAX_CAPACITIES) : [undefined];
  const checks = [];
  let notFresh = false;
  for (const [index, target] of targets.entries()) {
    progress(`  reading how recent FUAM's data is (${target ? `capacity ${target.name ?? target.id}` : 'any capacity'}) ...`);
    const id = `fuam-data-${index + 1}`;
    const read = await readNewest({ execute, fuam, capacityId: target?.id });
    if (read.problem) {
      checks.push(check(id, LABEL, 'warn', `${subject(target)}: could not be read (${read.problem})`, `${read.fix} The deployment does not need this: it only tells you how recent the data the app will show is.`));
      continue;
    }
    if (read.newestMs === null) {
      notFresh = true;
      checks.push(check(id, LABEL, 'warn', `${subject(target)}: FUAM holds no reading for it`,
        `Either FUAM's refresh has not run since this capacity was added, or this capacity is not one that FUAM monitors. ${refreshAdvice(fuam)}`));
      continue;
    }
    const hours = Math.max(0, (now - read.newestMs) / HOUR_MS);
    const verdict = ageVerdict(hours);
    const head = `${subject(target)}: the newest reading is ${describeAge(hours)} old (${whenText(read.newestMs)})`;
    if (verdict === 'fresh') { checks.push(check(id, LABEL, 'ok', `${head}: up to date (within ${FRESH_WITHIN_HOURS} hours)`)); continue; }
    notFresh = true;
    checks.push(check(id, LABEL, 'warn',
      verdict === 'stale'
        ? `${head}: older than ${STALE_AFTER_HOURS} hours, so the app calls it stale and ends its window at that reading`
        : `${head}: older than ${FRESH_WITHIN_HOURS} hours, and the app says how old the newest reading is`,
      refreshAdvice(fuam)));
  }
  if (distinct.length > targets.length) {
    checks.push(check('fuam-data-more', LABEL, 'warn', `${distinct.length - targets.length} more capacities of the models the app may read were not looked at (at most ${MAX_CAPACITIES} are)`));
  }
  if (notFresh) {
    progress(`  reading what FUAM's refresh pipeline did ...`);
    checks.push(await pipelineCheck({ fuam, story: await readPipeline({ fuam, request, pause }), request }));
  }
  return checks;
}
