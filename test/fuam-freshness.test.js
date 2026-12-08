import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FRESH_WITHIN_HOURS, STALE_AFTER_HOURS, ageVerdict, checkFuamFreshness, describeAge, executeQuery, newestAnyTimepointQuery, newestOf, newestTimepointQuery, pipelineParameters, placeholderProblem,
  readNewest, summarizeRuns, toTimeMs,
} from '../scripts/lib/fuam-freshness.mjs';

const WS = 'aaaaaaaa-1111-4111-8111-111111111111';
const MODEL = 'bbbbbbbb-2222-4222-8222-222222222222';
const PIPE = 'cccccccc-3333-4333-8333-333333333333';
const METRIC_WS = 'dddddddd-4444-4444-8444-444444444444';
const METRIC_MODEL = 'eeeeeeee-5555-4555-8555-555555555555';
const CAP = 'ffffffff-6666-4666-8666-666666666666';
const OTHER = '99999999-7777-4777-8777-777777777777';
const NOW = Date.parse('2026-11-12T12:00:00Z');
const fuam = { workspaceId: WS, workspaceName: 'FUAM', modelId: MODEL, modelName: 'FUAM_Core_SM' };
const hoursAgo = (hours) => new Date(NOW - hours * 3_600_000).toISOString().replace('Z', '');

// What the Power BI REST API answers to the query of one row.
const rowOf = (newest) => ({ status: 200, json: { results: [{ tables: [{ rows: [{ '[newest]': newest }] }] }] } });
const executing = (answerOf) => { const asked = []; const execute = async (call) => { asked.push(call); return answerOf(call, asked.length); }; execute.asked = asked; return execute; };
const freshAt = (hours) => executing(() => rowOf(hoursAgo(hours)));

const definitionOf = (parameters) => ({
  status: 200,
  json: { definition: { parts: [
    { path: 'pipeline-content.json', payload: Buffer.from(JSON.stringify({ properties: { parameters, activities: [] } })).toString('base64'), payloadType: 'InlineBase64' },
    { path: '.platform', payload: 'e30=', payloadType: 'InlineBase64' },
  ] } },
});
const GOOD_PARAMETERS = { metric_workspace: { type: 'string', defaultValue: METRIC_WS }, metric_dataset: { type: 'string', defaultValue: METRIC_MODEL }, metric_days_in_scope: { type: 'int', defaultValue: 2 } };
const run = (status, startedHoursAgo, invokeType = 'Scheduled', failureReason = null, tookMinutes = 23) => ({
  id: `run-${status}-${startedHoursAgo}`, status, invokeType, startTimeUtc: hoursAgo(startedHoursAgo), endTimeUtc: hoursAgo(startedHoursAgo - tookMinutes / 60), failureReason,
});

// The Fabric REST API as far as the pipeline is concerned; `routes` overrides an answer by "METHOD route".
const fabricFor = ({ pipelines = [{ id: PIPE, displayName: 'Load_Capacity_Metrics_E2E' }], runs = [run('Completed', 20)], definition = definitionOf(GOOD_PARAMETERS), routes = {} } = {}) => {
  const asked = [];
  const request = async (method, route) => {
    asked.push(`${method} ${route}`);
    if (routes[`${method} ${route}`]) return routes[`${method} ${route}`];
    if (route === `/workspaces/${WS}/items?type=DataPipeline`) return { status: 200, json: { value: pipelines } };
    if (route === `/workspaces/${WS}/items/${PIPE}/jobs/instances`) return { status: 200, json: { value: runs } };
    if (route === `/workspaces/${WS}/items/${PIPE}/getDefinition`) return definition;
    if (route === `/workspaces/${METRIC_WS}`) return { status: 200, json: { displayName: 'Capacity Metrics' } };
    if (route === `/workspaces/${METRIC_WS}/items/${METRIC_MODEL}`) return { status: 200, json: { type: 'SemanticModel', displayName: 'Capacity Metrics' } };
    return { status: 404, json: {} };
  };
  request.asked = asked;
  return request;
};
const freshness = (options) => checkFuamFreshness({ fuam, now: NOW, request: fabricFor(), ...options });

test('the thresholds are the ones of the app: up to date within 6 hours, stale after 48', () => {
  assert.equal(FRESH_WITHIN_HOURS, 6);
  assert.equal(STALE_AFTER_HOURS, 48);
  assert.equal(ageVerdict(0), 'fresh');
  assert.equal(ageVerdict(6), 'fresh', 'exactly 6 hours is still up to date');
  assert.equal(ageVerdict(6.01), 'recent');
  assert.equal(ageVerdict(48), 'recent', 'exactly 48 hours is not yet stale');
  assert.equal(ageVerdict(48.01), 'stale');
});

test('an age is said as the app says it: whole hours, and days from 72 hours', () => {
  assert.equal(describeAge(0.4), 'under an hour');
  assert.equal(describeAge(1), '1 hour');
  assert.equal(describeAge(26.4), '26 hours');
  assert.equal(describeAge(71), '71 hours');
  assert.equal(describeAge(72), '3 days');
  assert.equal(describeAge(7920), '330 days');
});

test('the query asks for the newest timepoint of the capacity in both spellings of its id, and of any capacity when none is known', () => {
  assert.equal(newestTimepointQuery('FAB1C015-0000-4000-8000-000000000015'), `EVALUATE
ROW(
  "newest",
  CALCULATE(MAX(capacity_metrics_by_timepoint[TimePoint]), capacity_metrics_by_timepoint[CapacityId] IN { "FAB1C015-0000-4000-8000-000000000015", "fab1c015-0000-4000-8000-000000000015" })
)`);
  assert.equal(newestTimepointQuery('fab1c015-0000-4000-8000-000000000015'), newestTimepointQuery('FAB1C015-0000-4000-8000-000000000015'));
  assert.equal(newestAnyTimepointQuery(), 'EVALUATE\nROW(\n  "newest",\n  MAX(capacity_metrics_by_timepoint[TimePoint])\n)');
});

test('the answer of the Power BI API is read as the app reads it: any key spelling, a time without a zone is UTC, a blank is no reading, a failed query is told apart', () => {
  const at = Date.parse('2026-11-12T10:00:00Z');
  for (const key of ['[newest]', 'newest', 'T[newest]', '[Newest]']) {
    assert.deepEqual(newestOf({ results: [{ tables: [{ rows: [{ [key]: '2026-11-12T10:00:15.1234567' }] }] }] }), { newestMs: at }, `${key}: rounded down to the 30 seconds of a timepoint`);
  }
  assert.deepEqual(newestOf({ results: [{ tables: [{ rows: [{ '[newest]': '2026-11-12T12:00:00+02:00' }] }] }] }), { newestMs: at }, 'a time that has a zone keeps it');
  assert.deepEqual(newestOf({ results: [{ tables: [{ rows: [{ '[newest]': null }] }] }] }), { newestMs: null });
  assert.deepEqual(newestOf({ results: [{ tables: [{ rows: [{}] }] }] }), { newestMs: null });
  assert.deepEqual(newestOf({ results: [{ tables: [{ rows: [] }] }] }), { newestMs: null });
  assert.deepEqual(newestOf({}), { newestMs: null });
  assert.deepEqual(newestOf({ results: [{ tables: [{ rows: [{ '[newest]': 'not a time' }] }] }] }), { newestMs: null });
  assert.match(newestOf({ results: [{ error: { code: 'DatasetExecuteQueriesError', 'pbi.error': { details: [{ code: 'DetailsMessage', detail: { value: 'Query (2, 3) The table capacity_metrics_by_timepoint was not found.\nMore' } }] } } }] }).problem,
    /^the query failed: Query \(2, 3\) The table capacity_metrics_by_timepoint was not found\. More$/);
  assert.equal(toTimeMs('2026-11-12'), Date.parse('2026-11-12T00:00:00Z'));
  assert.equal(toTimeMs(''), null);
});

test('one request is sent to the Power BI API for the model, with the query as text, and its answer is returned as it is', async () => {
  const seen = [];
  const answers = async (url, init) => { seen.push({ url, init }); return { status: 200, text: async () => '{"results":[]}' }; };
  const answer = await executeQuery({ workspaceId: WS, modelId: MODEL, dax: 'EVALUATE ROW("a", 1)', token: 'a-token', request: answers });
  assert.deepEqual(answer, { status: 200, json: { results: [] } });
  assert.equal(seen[0].url, `https://api.powerbi.com/v1.0/myorg/groups/${WS}/datasets/${MODEL}/executeQueries`);
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer a-token');
  assert.deepEqual(JSON.parse(seen[0].init.body), { queries: [{ query: 'EVALUATE ROW("a", 1)' }], serializerSettings: { includeNulls: true } });
  assert.deepEqual(await executeQuery({ workspaceId: WS, modelId: MODEL, dax: 'x', token: 't', request: async () => ({ status: 400, text: async () => 'not json' }) }), { status: 400, json: 'not json' });
});

test('a capacity whose newest reading is within 6 hours is ok, and the pipeline is not even looked at', async () => {
  const execute = freshAt(2.2);
  const request = fabricFor();
  const checks = await freshness({ capacities: [{ id: CAP.toUpperCase(), name: 'Cap One' }], execute, request });
  assert.deepEqual(checks.map((entry) => [entry.id, entry.status]), [['fuam-data-1', 'ok']]);
  assert.equal(checks[0].detail, 'the capacity "Cap One": the newest reading is 2 hours old (2026-11-12 09:48 UTC): up to date (within 6 hours)');
  assert.equal(execute.asked.length, 1);
  assert.deepEqual(execute.asked[0], { workspaceId: WS, modelId: MODEL, dax: newestTimepointQuery(CAP) });
  assert.deepEqual(request.asked, [], 'nothing is read about the pipeline when the data is up to date');
});

test('an older reading is a warning that says how old it is, what the app does with it, and how to bring FUAM up to date', async () => {
  const recent = await freshness({ capacities: [{ id: CAP, name: 'Cap One' }], execute: freshAt(26.4) });
  const data = recent.find((entry) => entry.id === 'fuam-data-1');
  assert.equal(data.status, 'warn');
  assert.match(data.detail, /^the capacity "Cap One": the newest reading is 26 hours old \(2026-11-11 09:36 UTC\): older than 6 hours, and the app says how old the newest reading is$/);
  assert.match(data.fix, /^Run Load_Capacity_Metrics_E2E in the FUAM workspace "FUAM" with its two parameters, metric_workspace and metric_dataset, set to the workspace and the semantic model of the Capacity Metrics app, keep the capacity running during the run, and schedule the pipeline so that the data stays recent\.$/);

  const stale = await freshness({ capacities: [{ id: CAP, name: 'Cap One' }], execute: freshAt(77) });
  const old = stale.find((entry) => entry.id === 'fuam-data-1');
  assert.equal(old.status, 'warn');
  assert.match(old.detail, /3 days old.*older than 48 hours, so the app calls it stale and ends its window at that reading/);
  assert.equal(stale.every((entry) => entry.status !== 'fail'), true, 'an old reading never stops a deployment');
});

test('a capacity that FUAM holds no reading for is a warning that says so', async () => {
  const [data] = await freshness({ capacities: [{ id: CAP }], execute: executing(() => rowOf(null)) });
  assert.equal(data.status, 'warn');
  assert.equal(data.detail, `the capacity ${CAP}: FUAM holds no reading for it`);
  assert.match(data.fix, /not one that FUAM monitors.*Run Load_Capacity_Metrics_E2E/);
});

test('a reading that cannot be had is a warning, never a failure, and names the right that is missing', async () => {
  const ask = (answer) => freshness({ capacities: [{ id: CAP, name: 'Cap One' }], execute: executing(answer) });
  const NAMED_SETTING = /"Semantic Model Execute Queries REST API" \(earlier "Dataset Execute Queries REST API"\) has to be on/;
  for (const status of [401, 403]) {
    const [data] = await ask(() => ({ status, json: { error: { code: 'PowerBINotAuthorizedException' } } }));
    assert.equal(data.status, 'warn');
    assert.match(data.detail, new RegExp(`could not be read \\(the Power BI API turned this account away \\(HTTP ${status}\\)\\)`));
    assert.match(data.fix, /needs the Build permission on FUAM_Core_SM \(read access alone is not enough\).*"Dataset Execute Queries REST API".*The deployment does not need this/s);
    assert.match(data.fix, NAMED_SETTING);
  }
  // The same 404 is what the API answers for a model it does not find and for an account that has Read without Build (measured with a least-privilege deployer: Read gave 404, Build gave 200).
  const notFound = (await ask(() => ({ status: 404, json: { error: { code: 'PowerBIEntityNotFound' } } })))[0];
  assert.equal(notFound.status, 'warn');
  assert.match(notFound.detail, /does not find the model for this account, or this account has no right to query it \(HTTP 404\)/);
  assert.match(notFound.fix, /answers 404 both for a model it does not find and for an account that can read the model but not query it: Read alone gets the same 404, Build gets the answer/);
  assert.match(notFound.fix, /Ask the owner of FUAM_Core_SM for the Build permission on it/);
  assert.match(notFound.fix, NAMED_SETTING);
  assert.match(notFound.fix, /If the account does have Build, check that the workspace and the model are the ones this line names\..*The deployment does not need this/s);
  assert.match((await ask(() => ({ status: 429, json: { error: { message: 'Too many requests' } } })))[0].detail, /answered HTTP 429 \(Too many requests\)/);
  assert.match((await ask(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); }))[0].detail, /did not answer \(ECONNRESET\)/);
  assert.match((await ask(() => { throw Object.assign(new Error('no token'), { code: 'NO_TOKEN' }); }))[0].detail, /no token for the Power BI API can be issued for this sign-in/);
  const failed = await ask(() => ({ status: 200, json: { results: [{ error: { code: 'DatasetExecuteQueriesError', message: 'The model cannot be reached' } }] } }));
  assert.equal(failed[0].status, 'warn');
  assert.match(failed[0].detail, /the query failed: The model cannot be reached/);
  assert.equal(failed.some((entry) => entry.status === 'fail'), false);
  // A DAX error is an HTTP 400 whose body holds the engine's message (the documented behavior of Execute Queries): the message is kept, and the advice is about the model, not about waiting.
  const dax = await ask(() => ({ status: 400, json: { error: { code: 'DatasetExecuteQueriesError', 'pbi.error': { code: 'DatasetExecuteQueriesError', details: [{ code: 'DetailsMessage', detail: { type: 1, value: 'Query (3, 5) The table capacity_metrics_by_timepoint was not found.' } }] } } } }));
  assert.equal(dax[0].status, 'warn');
  assert.match(dax[0].detail, /could not be read \(the query failed: Query \(3, 5\) The table capacity_metrics_by_timepoint was not found\.\)/);
  assert.match(dax[0].fix, /^The model answered with an error: open FUAM_Core_SM in Fabric and check that its data source can be read/);
  assert.match((await ask(() => ({ status: 400, json: { error: { code: 'DatasetExecuteQueriesError' } } })))[0].detail, /the query failed: DatasetExecuteQueriesError/);
  assert.match((await ask(() => ({ status: 400, json: 'Bad request: the query is not valid' })))[0].detail, /the query failed: Bad request: the query is not valid/);
  // An answer of another shape is no reason to throw: the details are not always a list, and an empty message says nothing.
  assert.match((await ask(() => ({ status: 400, json: { error: { code: 'DatasetExecuteQueriesError', 'pbi.error': { details: { code: 'DetailsMessage' } } } } })))[0].detail, /the query failed: DatasetExecuteQueriesError\)/);
  assert.match((await ask(() => ({ status: 400, json: { error: { code: 'DatasetExecuteQueriesError', message: '' } } })))[0].detail, /the query failed: DatasetExecuteQueriesError\)/);
  assert.match((await ask(() => ({ status: 400, json: { error: {} } })))[0].detail, /the query failed: no reason given\)/);
  assert.match((await ask(() => ({ status: 400 })))[0].detail, /the query failed: no reason given\)/);
  assert.match((await ask(() => ({ status: 200, json: { results: [{ error: { 'pbi.error': { details: 'a string' }, message: 'oops' } }] } })))[0].detail, /the query failed: oops\)/);
  assert.deepEqual(await readNewest({ execute: async () => rowOf(hoursAgo(1)), fuam, capacityId: CAP }), { newestMs: Math.floor((NOW - 3_600_000) / 30_000) * 30_000 });
});

test('with no capacity known (every model is allowed) the newest reading of any capacity is read, once', async () => {
  const execute = freshAt(3);
  const checks = await freshness({ capacities: [], execute });
  assert.deepEqual(checks.map((entry) => [entry.id, entry.status]), [['fuam-data-1', 'ok']]);
  assert.match(checks[0].detail, /^FUAM \(any capacity\): the newest reading is 3 hours old/);
  assert.equal(execute.asked.length, 1);
  assert.equal(execute.asked[0].dax, newestAnyTimepointQuery());
});

test('each capacity the app will serve is read once whatever the case of its id, and the number read is bounded and said', async () => {
  const execute = freshAt(1);
  const ids = Array.from({ length: 10 }, (_, index) => ({ id: `${String(index).repeat(8)}-0000-4000-8000-000000000000` }));
  const checks = await freshness({ capacities: [{ id: CAP.toUpperCase(), name: 'Cap One' }, { id: CAP, name: 'Cap One' }, { id: OTHER, name: 'Cap Two' }, ...ids], execute });
  assert.equal(execute.asked.length, 8, 'at most 8 capacities are read');
  assert.deepEqual(checks.slice(0, 2).map((entry) => entry.detail.split(':')[0]), ['the capacity "Cap One"', 'the capacity "Cap Two"']);
  assert.equal(execute.asked[0].dax, newestTimepointQuery(CAP));
  const more = checks.find((entry) => entry.id === 'fuam-data-more');
  assert.equal(more.status, 'warn');
  assert.match(more.detail, /^4 more capacities of the models the app may read were not looked at \(at most 8 are\)$/);
});

test('when the data is old the pipeline is described: its last run, whether anything schedules it, and what its parameters default to', async () => {
  const ok = await freshness({ capacities: [{ id: CAP, name: 'Cap One' }], execute: freshAt(20), request: fabricFor({ runs: [run('Completed', 20), run('Completed', 44)] }) });
  const pipeline = ok.find((entry) => entry.id === 'fuam-pipeline');
  assert.equal(pipeline.status, 'ok', 'a pipeline that ran and is scheduled is not blamed');
  assert.equal(pipeline.detail, 'Load_Capacity_Metrics_E2E in "FUAM": last run Completed on 2026-11-11 16:00 UTC (took 23 min)');

  const failed = await freshness({
    capacities: [{ id: CAP, name: 'Cap One' }], execute: freshAt(77),
    request: fabricFor({ runs: [run('Failed', 60, 'Manual', { errorCode: 'Failed', message: 'Capacity Metrics data structure is not compatible\nor connection to capacity metrics is not possible' }), run('Completed', 100, 'Manual')] }),
  });
  const bad = failed.find((entry) => entry.id === 'fuam-pipeline');
  assert.equal(bad.status, 'warn');
  assert.match(bad.detail, /last run Failed on 2026-11-10 00:00 UTC: Capacity Metrics data structure is not compatible or connection to capacity metrics is not possible/);
  assert.match(bad.detail, /the last one that completed started on 2026-11-08 08:00 UTC/);
  assert.match(bad.detail, /none of its listed runs was started by a schedule/);
  assert.match(bad.fix, /Its last run did not complete.*Nothing runs it by itself: add a schedule/);

  const never = await freshness({ capacities: [{ id: CAP }], execute: freshAt(30), request: fabricFor({ runs: [] }) });
  assert.match(never.find((entry) => entry.id === 'fuam-pipeline').detail, /it has never run \(no run is listed\)/);
  const none = await freshness({ capacities: [{ id: CAP }], execute: freshAt(30), request: fabricFor({ runs: [run('Failed', 30, 'Scheduled'), run('Cancelled', 50, 'Scheduled')] }) });
  assert.match(none.find((entry) => entry.id === 'fuam-pipeline').detail, /none of its 2 listed runs completed/);
});

test('a parameter that defaults to something that is not an id, or to an id that names nothing, is flagged', async () => {
  const cases = [
    [{ metric_workspace: { defaultValue: '<workspace id>' }, metric_dataset: { defaultValue: METRIC_MODEL } }, /its default for metric_workspace "<workspace id>" is not an id/],
    [{ metric_workspace: { defaultValue: METRIC_WS }, metric_dataset: { defaultValue: '00000000-0000-0000-0000-000000000000' } }, /its default for metric_dataset 00000000-0000-0000-0000-000000000000 is a placeholder, not an id/],
    [{ metric_workspace: { defaultValue: METRIC_WS }, metric_dataset: { defaultValue: '' } }, /its default for metric_dataset is blank/],
    [{ metric_workspace: { defaultValue: OTHER }, metric_dataset: { defaultValue: METRIC_MODEL } }, new RegExp(`its default for metric_workspace \\(${OTHER}\\) is not a workspace that this account can read`)],
    [{ metric_workspace: { defaultValue: METRIC_WS }, metric_dataset: { defaultValue: OTHER } }, new RegExp(`its default for metric_dataset \\(${OTHER}\\) is not a semantic model that this account can read in that workspace`)],
  ];
  for (const [parameters, expected] of cases) {
    const checks = await freshness({ capacities: [{ id: CAP }], execute: freshAt(30), request: fabricFor({ definition: definitionOf(parameters) }) });
    const pipeline = checks.find((entry) => entry.id === 'fuam-pipeline');
    assert.equal(pipeline.status, 'warn', JSON.stringify(parameters));
    assert.match(pipeline.detail, expected);
  }
  const placeholders = await freshness({ capacities: [{ id: CAP }], execute: freshAt(30), request: fabricFor({ definition: definitionOf({ metric_workspace: { defaultValue: 'x' }, metric_dataset: { defaultValue: 'y' } }) }) });
  assert.match(placeholders.find((entry) => entry.id === 'fuam-pipeline').fix, /Set metric_workspace when you run it.*id of the workspace of the Capacity Metrics app.*Set metric_dataset when you run it.*id of the semantic model/s);
  assert.equal(placeholderProblem(METRIC_WS), undefined);
  assert.equal(placeholderProblem('1'.repeat(8) + '-1111-1111-1111-' + '1'.repeat(12)), '11111111-1111-1111-1111-111111111111 is a placeholder, not an id');
});

test('a pipeline that cannot be read says which right is missing, and one that is not there says so; none of it fails', async () => {
  const refused = (route, status) => ({ [route]: { status, json: { errorCode: 'InsufficientPrivileges' } } });
  const noRuns = await freshness({ capacities: [{ id: CAP }], execute: freshAt(30), request: fabricFor({ routes: refused(`GET /workspaces/${WS}/items/${PIPE}/jobs/instances`, 403) }) });
  const runsText = noRuns.find((entry) => entry.id === 'fuam-pipeline');
  assert.equal(runsText.status, 'warn');
  assert.match(runsText.detail, /could not be read: its runs \(HTTP 403: listing them needs read access to the pipeline\)/);
  const noDefinition = await freshness({ capacities: [{ id: CAP }], execute: freshAt(30), request: fabricFor({ routes: refused(`POST /workspaces/${WS}/items/${PIPE}/getDefinition`, 403) }) });
  assert.match(noDefinition.find((entry) => entry.id === 'fuam-pipeline').detail, /could not be read: its parameters \(HTTP 403: reading the definition needs read and write access to the pipeline, for example the Contributor role in the workspace\)/);
  assert.match(noDefinition.find((entry) => entry.id === 'fuam-pipeline').detail, /last run Completed/, 'what could be read is still said');
  const absent = await freshness({ capacities: [{ id: CAP }], execute: freshAt(30), request: fabricFor({ pipelines: [] }) });
  const missing = absent.find((entry) => entry.id === 'fuam-pipeline');
  assert.equal(missing.status, 'warn');
  assert.match(missing.detail, /no pipeline called Load_Capacity_Metrics_E2E is listed in the workspace of FUAM for this account/);
  const broken = await freshness({ capacities: [{ id: CAP }], execute: freshAt(30), request: async () => { throw new Error('Fabric GET got no answer (ECONNRESET).'); } });
  assert.equal(broken.find((entry) => entry.id === 'fuam-pipeline').status, 'warn', 'a pipeline that cannot be reached is a warning');
  for (const checks of [noRuns, noDefinition, absent, broken]) assert.equal(checks.some((entry) => entry.status === 'fail'), false);
});

test('a definition that Fabric makes in the background is waited for, and an operation that fails is a refusal', async () => {
  const OP = '12345678-aaaa-4aaa-8aaa-123456789012';
  const pauses = [];
  const states = [{ status: 200, json: { status: 'Running' } }, { status: 200, json: { status: 'Succeeded' } }];
  const background = {
    [`POST /workspaces/${WS}/items/${PIPE}/getDefinition`]: { status: 202, json: '', operationId: OP, retryAfter: 3 },
    [`GET /operations/${OP}`]: undefined,
    [`GET /operations/${OP}/result`]: definitionOf({ metric_workspace: { defaultValue: '<id>' }, metric_dataset: { defaultValue: METRIC_MODEL } }),
  };
  const request = fabricFor({ routes: background });
  const polled = async (method, route) => (method === 'GET' && route === `/operations/${OP}` ? states.shift() : request(method, route));
  const checks = await freshness({ capacities: [{ id: CAP }], execute: freshAt(30), request: polled, pause: async (ms) => { pauses.push(ms); } });
  assert.deepEqual(pauses, [3000, 3000], 'asked again after the time Fabric gave');
  assert.match(checks.find((entry) => entry.id === 'fuam-pipeline').detail, /metric_workspace "<id>" is not an id/);

  const failing = fabricFor({ routes: { [`POST /workspaces/${WS}/items/${PIPE}/getDefinition`]: { status: 202, json: '', operationId: OP }, [`GET /operations/${OP}`]: { status: 200, json: { status: 'Failed' } } } });
  const failed = await freshness({ capacities: [{ id: CAP }], execute: freshAt(30), request: failing });
  assert.match(failed.find((entry) => entry.id === 'fuam-pipeline').detail, /its parameters \(HTTP 500/);
});

test('the runs of a pipeline are put in order, the way each ended is kept, and a run with no start is left out', () => {
  const summary = summarizeRuns([
    { status: 'Completed', invokeType: 'Manual', startTimeUtc: '2026-11-10T08:00:00.1234567', endTimeUtc: '2026-11-10T08:20:00' },
    { status: 'Failed', invokeType: 'Scheduled', startTimeUtc: '2026-11-11T08:00:00', failureReason: { errorCode: 'Boom', message: 'It broke' } },
    { status: 'Completed', invokeType: 'Manual' },
    null,
  ]);
  assert.equal(summary.count, 2);
  assert.equal(summary.last.status, 'Failed');
  assert.equal(summary.last.reason, 'It broke');
  assert.equal(summary.lastCompleted.startedMs, Date.parse('2026-11-10T08:00:00.123Z'));
  assert.equal(summary.scheduled, true);
  assert.deepEqual(summarizeRuns(undefined), { count: 0, last: undefined, lastCompleted: undefined, scheduled: false });
});

test('the default values of the two parameters are read from the definition, and a definition that is not understood says nothing', () => {
  assert.deepEqual(pipelineParameters(definitionOf(GOOD_PARAMETERS).json), { metric_workspace: METRIC_WS, metric_dataset: METRIC_MODEL });
  assert.deepEqual(pipelineParameters(definitionOf({ Metric_Workspace: { defaultValue: 'x' } }).json), { metric_workspace: 'x' }, 'the name is matched whatever its case');
  assert.deepEqual(pipelineParameters(definitionOf({ other: { defaultValue: 1 } }).json), {});
  assert.equal(pipelineParameters({ definition: { parts: [{ path: '.platform', payload: 'e30=' }] } }), undefined);
  assert.equal(pipelineParameters({ definition: { parts: [{ path: 'pipeline-content.json', payload: Buffer.from('not json').toString('base64') }] } }), undefined);
  assert.equal(pipelineParameters(undefined), undefined);
});
