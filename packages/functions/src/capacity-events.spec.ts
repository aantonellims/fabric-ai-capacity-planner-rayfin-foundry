import { describe, expect, it, vi } from 'vitest';

import {
  MAX_OPERATIONS_ROWS,
  operationsQuery as operationsQueryAt,
  operationsWindowProblem,
} from '@rayfin-app/shared';

import {
  DATABASE_SECRET,
  KUSTO_SCOPE,
  QUERY_URI_SECRET,
  SETTING_NAMES,
  capacityEventsStatus,
  operationsNotConfigured,
  readCapacityOperations as readCapacityOperationsAt,
  readSettings,
  readTarget,
  runCapacityOperations as runCapacityOperationsAt,
  signIn,
  type CapacityEventOperationsRequest,
  type CapacityEventsCredential,
  type CapacityEventsSettings,
  type CapacityEventsTarget,
  type SettingValues,
} from './capacity-events.js';
import { ALL_MODELS, NOT_CONFIGURED, type AllowList } from './allow-list.js';

const MODEL = 'FAB1C003-0000-4000-8000-000000000003';
const URI = 'https://trd-0abc0abc0abc0abc0a.z7.kusto.fabric.microsoft.com';
const TARGET: CapacityEventsTarget = { queryUri: URI, database: 'Capacity Utilization' };
const TOKEN = 'eyJ.secret-token.value';
const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
const SECRET = 'Zk8Q~fake-client_secret.value-123';
const CREDENTIAL: CapacityEventsCredential = { tenantId: TENANT, clientId: CLIENT.toLowerCase(), clientSecret: SECRET };
const VALUES: SettingValues = { queryUri: URI, database: 'Capacity Utilization', tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET };
const SETTINGS: CapacityEventsSettings = { target: TARGET, credential: CREDENTIAL };
const SIGN_IN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;

// An answer whose table has other columns than the operations': not what the query returns.
const OTHER_COLUMNS = ['model', 'operations', 'average'].map((ColumnName) => ({ ColumnName, DataType: 'String' }));
const OTHER_ANSWER = {
  Tables: [
    { TableName: 'Table_0', Columns: OTHER_COLUMNS, Rows: [[MODEL.toLowerCase(), 56, 0.438]] },
    { TableName: 'Table_1', Columns: [{ ColumnName: 'Value', DataType: 'String' }], Rows: [['{"Visualization":null}']] },
  ],
};

const respond = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const fetchOf = (...answers: Array<Response | Error>) => {
  const queue = [...answers];
  return vi.fn(async () => {
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next ?? respond(500, '');
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
};

describe('readTarget', () => {
  it('is not connected when neither setting is set, and says nothing', () => {
    expect(readTarget(undefined, undefined)).toEqual({ target: null, message: '' });
    expect(readTarget('  ', '')).toEqual({ target: null, message: '' });
  });

  it('asks for the missing one when only one is set', () => {
    expect(readTarget(URI, undefined).message).toContain(DATABASE_SECRET);
    expect(readTarget(undefined, 'Capacity Utilization').message).toContain(QUERY_URI_SECRET);
  });

  it('accepts the address of a Fabric KQL database and the name of a database with spaces', () => {
    expect(readTarget(`${URI}/`, ' Capacity Utilization ').target).toEqual(TARGET);
  });

  it('refuses an address that is not a Fabric KQL query address, so the token only goes to one', () => {
    for (const bad of [
      'http://trd-0abc.z7.kusto.fabric.microsoft.com',
      'https://kusto.fabric.microsoft.com.evil.example',
      'https://evil.example/trd-0abc.z7.kusto.fabric.microsoft.com',
      'https://trd-0abc.z7.kusto.fabric.microsoft.com:8443',
      'https://user:pass@trd-0abc.z7.kusto.fabric.microsoft.com',
      'https://trd-0abc.z7.kusto.fabric.microsoft.com/v1/rest/query',
      'https://help.kusto.windows.net',
      'https://trd-0abc.z7.kusto.fabric.microsoft.com?x=1',
    ]) {
      const { target, message } = readTarget(bad, 'Capacity Utilization');
      expect(target, bad).toBeNull();
      expect(message, bad).toContain(QUERY_URI_SECRET);
    }
  });

  it('refuses a database name with anything but letters, digits, spaces, dots, dashes and underscores', () => {
    for (const bad of ['Capacity"; .drop', 'a/b', '-leading', 'x'.repeat(129), 'two\nlines']) {
      expect(readTarget(URI, bad).target, bad).toBeNull();
    }
  });
});

describe('readSettings', () => {
  it('is not connected, and says nothing, when none of the five settings is set', () => {
    expect(readSettings({})).toEqual({ settings: null, message: '' });
    expect(readSettings({ queryUri: ' ', database: '', tenantId: null, clientId: undefined, clientSecret: '' })).toEqual({ settings: null, message: '' });
  });

  it('names the settings that are missing, never a value, when only some are set', () => {
    const some = readSettings({ queryUri: URI, database: 'Capacity Utilization' });
    expect(some.settings).toBeNull();
    for (const name of [SETTING_NAMES.tenantId, SETTING_NAMES.clientId, SETTING_NAMES.clientSecret]) expect(some.message).toContain(name);
    expect(some.message).not.toContain(URI);

    const one = readSettings({ ...VALUES, clientSecret: undefined });
    expect(one.message).toContain(`${SETTING_NAMES.clientSecret} is not set`);
    expect(one.message).not.toContain(SECRET);
  });

  it('reads all five, trimmed, with the ids in lower case', () => {
    expect(readSettings({ queryUri: ` ${URI}/ `, database: ' Capacity Utilization ', tenantId: ` ${TENANT} `, clientId: CLIENT, clientSecret: ` ${SECRET} ` })).toEqual({ settings: SETTINGS, message: '' });
  });

  it('says which setting is wrong, and why, without repeating its value', () => {
    const cases: Array<[Partial<SettingValues>, string, RegExp]> = [
      [{ queryUri: 'https://evil.example' }, SETTING_NAMES.queryUri, /query address/],
      [{ database: 'a/b' }, SETTING_NAMES.database, /database name/],
      [{ tenantId: 'contoso.onmicrosoft.com' }, SETTING_NAMES.tenantId, /tenant id/],
      [{ clientId: 'not-a-guid' }, SETTING_NAMES.clientId, /client\) id/],
      [{ clientSecret: 'short' }, SETTING_NAMES.clientSecret, /client secret/],
      [{ clientSecret: 'has a space in it, which a secret never has' }, SETTING_NAMES.clientSecret, /client secret/],
      [{ clientSecret: '99999999-8888-7777-6666-555555555555' }, SETTING_NAMES.clientSecret, /value, not its id/],
    ];
    for (const [change, name, why] of cases) {
      const { settings, message } = readSettings({ ...VALUES, ...change });
      expect(settings, JSON.stringify(change)).toBeNull();
      expect(message, JSON.stringify(change)).toContain(name);
      expect(message, JSON.stringify(change)).toMatch(why);
      for (const value of Object.values(change)) expect(message).not.toContain(String(value));
    }
  });
});

describe('capacityEventsStatus', () => {
  it('tells whether the app is connected, and to which database', () => {
    expect(capacityEventsStatus(VALUES, 1_000)).toEqual({ configured: true, database: 'Capacity Utilization', message: '', serverTimeMs: 1_000 });
    expect(capacityEventsStatus({}, 1_000)).toEqual({ configured: false, database: '', message: '', serverTimeMs: 1_000 });
    expect(capacityEventsStatus({ ...VALUES, queryUri: 'nope' }).configured).toBe(false);
    expect(capacityEventsStatus({ ...VALUES, queryUri: 'nope' }).message).toContain(QUERY_URI_SECRET);
  });

  it('carries the clock of the function host, which the app compares with its own', () => {
    const before = Date.now();
    const { serverTimeMs } = capacityEventsStatus(VALUES);
    expect(serverTimeMs).toBeGreaterThanOrEqual(before);
    expect(serverTimeMs).toBeLessThanOrEqual(Date.now());
  });

  it('is not connected, and says what is missing, until the service principal is set too', () => {
    const status = capacityEventsStatus({ queryUri: URI, database: 'Capacity Utilization' });
    expect(status.configured).toBe(false);
    expect(status.message).toContain(SETTING_NAMES.clientSecret);
  });

  it('never carries a secret', () => {
    expect(JSON.stringify(capacityEventsStatus(VALUES))).not.toContain(SECRET);
    expect(JSON.stringify(capacityEventsStatus({ ...VALUES, clientId: 'bad' }))).not.toContain(SECRET);
  });
});

const calls = (doFetch: unknown) => (doFetch as { mock: { calls: [string, RequestInit][] } }).mock.calls;
const tokenAnswer = () => respond(200, { token_type: 'Bearer', expires_in: 3599, access_token: TOKEN });
const refused = (code: number, status = 401) =>
  respond(status, { error: 'invalid_client', error_codes: [code], error_description: `AADSTS${code}: refused. Trace ID: 0f0f0f0f Correlation ID: 1a1a1a1a Timestamp: 2026-11-18 11:00:00Z`, trace_id: '0f0f0f0f' });

describe('signIn', () => {
  it('asks Microsoft Entra for a token for the KQL service with the service principal’s secret, and nothing else', async () => {
    const doFetch = fetchOf(tokenAnswer());
    const result = await signIn(CREDENTIAL, doFetch);

    expect(result).toEqual({ ok: true, token: TOKEN });
    const [url, init] = calls(doFetch)[0];
    expect(url).toBe(SIGN_IN_URL);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(init.body as string);
    expect(Object.fromEntries(form)).toEqual({ grant_type: 'client_credentials', client_id: CLIENT.toLowerCase(), client_secret: SECRET, scope: KUSTO_SCOPE });
    expect(KUSTO_SCOPE).toBe('https://kusto.kusto.windows.net/.default');
  });

  it.each([
    [7000215, 401, /AADSTS7000215.*CAPACITY_EVENTS_CLIENT_SECRET.*value, not its id/],
    [7000222, 401, /secret has expired.*create a new one/],
    [700016, 400, /does not know this client id.*CAPACITY_EVENTS_CLIENT_ID/],
    [90002, 400, /does not know this tenant.*CAPACITY_EVENTS_TENANT_ID/],
    [900023, 400, /does not know this tenant/],
    [50126, 400, /did not sign the service principal in \(AADSTS50126\)/],
  ])('says in words why Microsoft Entra refused error %i, from its error number alone', async (code, status, message) => {
    const result = await signIn(CREDENTIAL, fetchOf(refused(code, status)));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(message);
    expect(result.message).not.toContain('Trace ID');
    expect(result.message).not.toContain('0f0f0f0f');
  });

  it('says so when Microsoft Entra does not answer, answers without a number, or takes too long', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    expect(await signIn(CREDENTIAL, fetchOf(respond(503, '')))).toEqual({ ok: false, message: 'Microsoft Entra is not answering right now. Try again in a moment.' });
    expect(await signIn(CREDENTIAL, fetchOf(respond(400, 'not json')))).toEqual({ ok: false, message: 'Microsoft Entra did not sign the service principal in (HTTP 400).' });
    expect(await signIn(CREDENTIAL, fetchOf(respond(200, { token_type: 'Bearer' })))).toMatchObject({ ok: false });
    expect(await signIn(CREDENTIAL, fetchOf(timeout))).toEqual({ ok: false, message: 'Microsoft Entra took too long to answer. Try again in a moment.' });
    expect(await signIn(CREDENTIAL, fetchOf(new TypeError('fetch failed')))).toEqual({ ok: false, message: 'Microsoft Entra could not be reached to sign the service principal in.' });
    log.mockRestore();
  });

  it('never returns or logs the secret, whatever Microsoft Entra answers', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const seen: string[] = [];
    for (const answer of [refused(7000215), refused(7000222), respond(500, `echo ${SECRET}`), new TypeError(`failed for ${SECRET}`)]) {
      seen.push(JSON.stringify(await signIn(CREDENTIAL, fetchOf(answer))));
    }
    seen.push(JSON.stringify(log.mock.calls), JSON.stringify(errors.mock.calls));
    log.mockRestore();
    errors.mockRestore();
    expect(seen.join('\n')).not.toContain(SECRET);
  });
});

const WINDOW = { fromUtc: '2026-11-18T13:21:00Z', toUtc: '2026-11-18T13:24:30.500Z' };
// The moment the specs stand at, a minute and a half after the window: the clock of the function is given to it, not read.
const NOW = Date.parse('2026-11-18T13:26:00Z');
// These specs say "no limit" as null and a list as a set of ids; the app's allow-list has three modes (see allow-list.ts).
const asAllowList = (allowed: ReadonlySet<string> | AllowList | null): AllowList =>
  allowed === null ? ALL_MODELS : 'mode' in allowed ? allowed : { mode: 'list', ids: allowed };
const readCapacityOperations = (request: CapacityEventOperationsRequest, token: string, target: CapacityEventsTarget, allowed: ReadonlySet<string> | AllowList | null, doFetch?: typeof fetch) =>
  readCapacityOperationsAt(request, token, target, asAllowList(allowed), doFetch, NOW);
const runCapacityOperations = (request: CapacityEventOperationsRequest, settings: CapacityEventsSettings, allowed: ReadonlySet<string> | AllowList | null, doFetch?: typeof fetch) =>
  runCapacityOperationsAt(request, settings, asAllowList(allowed), doFetch, NOW);
const operationsQuery = (model: string, window: { fromUtc: string; toUtc: string }) => operationsQueryAt(model, window, NOW);
const OPERATION_COLUMNS = [
  { ColumnName: 'startUtc', DataType: 'DateTime' },
  { ColumnName: 'durationMs', DataType: 'Int64' },
  { ColumnName: 'cuSeconds', DataType: 'Double' },
  { ColumnName: 'delayMs', DataType: 'Int64' },
];
const operationsAnswer = (rows: unknown[][]) => ({ Tables: [{ TableName: 'Table_0', Columns: OPERATION_COLUMNS, Rows: rows }] });

describe('readCapacityOperations', () => {
  it('runs the one fixed operations query for the window on the configured database and lists the operations', async () => {
    const doFetch = fetchOf(
      respond(200, operationsAnswer([['2026-11-18T13:21:21.7333683Z', 1180, 8.256, 0], ['2026-11-18T13:21:22.96Z', 16, 0.256, 0]]))
    );
    const result = await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, doFetch);

    expect(result).toEqual({
      ok: true,
      code: '',
      message: '',
      operations: [
        { startUtc: '2026-11-18T13:21:21.7333683Z', durationMs: 1180, cuSeconds: 8.256, delayMs: 0 },
        { startUtc: '2026-11-18T13:21:22.96Z', durationMs: 16, cuSeconds: 0.256, delayMs: 0 },
      ],
      truncated: false,
      database: 'Capacity Utilization',
    });
    const [url, init] = calls(doFetch)[0];
    expect(url).toBe(`${URI}/v1/rest/query`);
    const body = JSON.parse(init.body as string) as { db: string; csl: string; properties: { Options: Record<string, unknown> } };
    expect(body.csl).toBe(operationsQuery(MODEL, WINDOW));
    expect(body.csl).toContain('operationStartTime >= datetime(2026-11-18T13:21:00Z) and operationStartTime < datetime(2026-11-18T13:24:30.500Z)');
    expect(body.properties.Options.request_readonly).toBe(true);
  });

  it('leaves out the operations that were billed on demand, which draw no capacity unit: an anti-join with the raw events of the same window and one hour more, and nothing else is read', async () => {
    const csl = operationsQuery(MODEL, WINDOW) ?? '';
    expect(csl).toContain('let onDemand = CapacityEventsRaw');
    // `time` is a KQL keyword: bracketed, as the accelerator's own queries write it. Left bare, the service refuses the whole query.
    expect(csl).toContain("| where ['time'] >= datetime(2026-11-18T13:21:00Z) and ['time'] < datetime(2026-11-18T13:24:30.500Z) + 1h");
    expect(csl).not.toMatch(/\| where time /);
    expect(csl).toContain('| where tostring(data.billingMode) == "OnDemand"');
    expect(csl).toContain('| project id;');
    expect(csl).toContain('| join kind=leftanti onDemand on id');
    // The join follows every filter of the model and comes before what is returned, so the rows and their columns are the ones that were asked for.
    expect(csl.indexOf('join kind=leftanti')).toBeGreaterThan(csl.indexOf('where status !in'));
    expect(csl.indexOf('join kind=leftanti')).toBeLessThan(csl.indexOf('| project startUtc'));
    // Still one read-only query, from validated values: the model id and the two moments are the only things written into it.
    const written = csl.replaceAll(MODEL.toLowerCase(), 'MODEL').replaceAll('2026-11-18T13:21:00Z', 'FROM').replaceAll('2026-11-18T13:24:30.500Z', 'TO');
    expect(written).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(written.match(/\bdatetime\(/g)).toHaveLength(4);
    expect(csl).not.toMatch(/\.(set|drop|create|alter|ingest|delete)\b/);
    const doFetch = fetchOf(respond(200, operationsAnswer([])));
    await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, doFetch);
    const [, init] = calls(doFetch)[0];
    expect((JSON.parse(init.body as string) as { properties: { Options: Record<string, unknown> } }).properties.Options.request_readonly).toBe(true);
  });

  it('is a good answer, with nothing listed, when the window holds no operation yet', async () => {
    const result = await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, fetchOf(respond(200, operationsAnswer([]))));
    expect(result).toMatchObject({ ok: true, operations: [], truncated: false });
  });

  it('leaves out a row that cannot be read, reads a missing delay as none, and says when the window was cut short', async () => {
    const rows = [
      ['not a moment', 10, 1, 0],
      ['2026-11-18T13:21:30Z', -5, 1, 0],
      ['2026-11-18T13:21:31Z', 10, 'a lot', 0],
      ['2026-11-18T13:21:32Z', 10, 0.5, null],
    ];
    const result = await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, fetchOf(respond(200, operationsAnswer(rows))));
    expect(result.operations).toEqual([{ startUtc: '2026-11-18T13:21:32Z', durationMs: 10, cuSeconds: 0.5, delayMs: 0 }]);

    const many = Array.from({ length: MAX_OPERATIONS_ROWS }, (_, i) => [`2026-11-18T13:21:${String(i % 60).padStart(2, '0')}Z`, 16, 0.256, 0]);
    expect((await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, fetchOf(respond(200, operationsAnswer(many))))).truncated).toBe(true);
  });

  it('finds the columns by name, whatever their order, and refuses an answer without them', async () => {
    const reordered = {
      Tables: [{ TableName: 'Table_0', Columns: [OPERATION_COLUMNS[2], OPERATION_COLUMNS[0], OPERATION_COLUMNS[3], OPERATION_COLUMNS[1]], Rows: [[0.256, '2026-11-18T13:21:32Z', 0, 16]] }],
    };
    expect((await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, fetchOf(respond(200, reordered)))).operations).toEqual([
      { startUtc: '2026-11-18T13:21:32Z', durationMs: 16, cuSeconds: 0.256, delayMs: 0 },
    ]);
    for (const body of [{ Tables: [] }, OTHER_ANSWER, 'not json', { nope: true }]) {
      expect(await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, fetchOf(respond(200, body)))).toMatchObject({ ok: false, code: 'query-error' });
    }
  });

  it('never calls the database for a model id or a window that is not valid, and keeps to the list of models', async () => {
    const doFetch = fetchOf(respond(200, operationsAnswer([])));
    const bad = [
      { model: `${MODEL}); .drop table CapacityOperation //`, ...WINDOW },
      { model: 'not-a-guid', ...WINDOW },
      { model: MODEL, fromUtc: '2026-11-18T13:21:00Z', toUtc: '2026-11-18T13:21:00Z' },
      { model: MODEL, fromUtc: '2026-11-18T13:25:00Z', toUtc: '2026-11-18T13:21:00Z' },
      { model: MODEL, fromUtc: '2026-11-18T13:21:00Z', toUtc: '2026-11-18T19:21:01Z' },
      { model: MODEL, fromUtc: '2026-02-30T13:21:00Z', toUtc: '2026-11-18T13:21:00Z' },
      { model: MODEL, fromUtc: '2026-11-18T13:21:00Z) | take 1 //', toUtc: '2026-11-18T13:22:00Z' },
      { model: MODEL, fromUtc: undefined as unknown as string, toUtc: '2026-11-18T13:22:00Z' },
    ];
    for (const request of bad) {
      const result = await readCapacityOperations(request, TOKEN, TARGET, null, doFetch);
      expect(result, JSON.stringify(request)).toMatchObject({ ok: false, code: 'bad-request', operations: [] });
    }
    expect(await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, new Set(['00000000-0000-0000-0000-000000000000']), doFetch)).toMatchObject({ ok: false, code: 'not-allowed' });
    // A list with no model on it reads none: the same refusal, never a free read.
    expect(await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, new Set(), doFetch)).toMatchObject({ ok: false, code: 'not-allowed', operations: [] });
    expect(doFetch).not.toHaveBeenCalled();
  });

  it('reads no model while the allow-list is not set: the code not-configured with its own message, before anything is sent', async () => {
    const doFetch = fetchOf(tokenAnswer(), respond(200, operationsAnswer([])));
    for (const request of [{ model: MODEL, ...WINDOW }, { model: 'not-a-guid', ...WINDOW }]) {
      const read = await readCapacityOperations(request, TOKEN, TARGET, NOT_CONFIGURED, doFetch);
      expect(read, JSON.stringify(request)).toMatchObject({ ok: false, code: 'not-configured', operations: [], truncated: false, database: 'Capacity Utilization' });
      expect(read.message).toMatch(/allow-list .* not set/);
      expect(read.message).not.toMatch(/accelerator/);
      expect(await runCapacityOperations(request, SETTINGS, NOT_CONFIGURED, doFetch), JSON.stringify(request)).toMatchObject({ ok: false, code: 'not-configured' });
    }
    expect(doFetch).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'no-token', /did not accept the service principal’s token/],
    [403, 'no-permission', /Viewer role/],
    [404, 'not-found', /not found at that address/],
    [429, 'busy', /busy/],
    [503, 'unavailable', /returned 503/],
  ])('says what happened on HTTP %i, with nothing listed', async (status, code, message) => {
    const result = await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, fetchOf(respond(status, '')));
    expect(result).toMatchObject({ ok: false, code, operations: [], truncated: false, database: 'Capacity Utilization' });
    expect(result.message).toMatch(message);
  });

  it('gives the short reason Kusto refused a query, without its stack', async () => {
    const error = { error: { code: 'BadRequest_SemanticError', message: 'Request is invalid and cannot be executed.', '@message': `Semantic error: 'CapacityOperation' could not be resolved.${' x'.repeat(400)}`, '@context': { clientRequestId: 'abc' } } };
    const result = await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, fetchOf(respond(400, error)));
    expect(result.code).toBe('query-error');
    expect(result.message).toContain("Semantic error: 'CapacityOperation' could not be resolved.");
    expect(result.message).not.toContain('clientRequestId');
    expect(result.message.length).toBeLessThan(400);
  });

  it('reports a timeout and an unreachable database, and never leaves a thrown error', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    expect(await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, fetchOf(timeout))).toMatchObject({ ok: false, code: 'timeout' });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, fetchOf(new TypeError('fetch failed')))).toMatchObject({ ok: false, code: 'unavailable' });
    logged.mockRestore();
  });

  it('never returns or logs the token, whatever the database answers', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const answers: Array<Response | Error> = [respond(200, operationsAnswer([['2026-11-18T13:21:32Z', 16, 0.256, 0]])), respond(401, ''), respond(400, { error: { message: 'bad' } }), new TypeError('fetch failed')];
    const seen: string[] = [];
    for (const answer of answers) {
      seen.push(JSON.stringify(await readCapacityOperations({ model: MODEL, ...WINDOW }, TOKEN, TARGET, null, fetchOf(answer))));
    }
    seen.push(JSON.stringify(log.mock.calls), JSON.stringify(errors.mock.calls));
    log.mockRestore();
    errors.mockRestore();
    expect(seen.join('\n')).not.toContain(TOKEN);
    expect(seen.join('\n')).not.toContain('secret-token');
  });

  it('tells the admin to give the service principal the Viewer role when the database refuses it, after signing in', async () => {
    const result = await runCapacityOperations({ model: MODEL, ...WINDOW }, SETTINGS, null, fetchOf(tokenAnswer(), respond(403, '')));
    expect(result).toMatchObject({ ok: false, code: 'no-permission' });
    expect(result.message).toMatch(/service principal cannot read this KQL database.*Viewer role/);
  });

  it('signs in first on the whole read, never leaks the token or the secret, and answers “not connected” without a call', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const doFetch = fetchOf(tokenAnswer(), respond(200, operationsAnswer([['2026-11-18T13:21:32Z', 16, 0.256, 0]])));
    const result = await runCapacityOperations({ model: MODEL, ...WINDOW }, SETTINGS, null, doFetch);
    const logged = JSON.stringify(log.mock.calls);
    log.mockRestore();
    expect(result.ok).toBe(true);
    expect(calls(doFetch)[0][0]).toBe(SIGN_IN_URL);
    expect(calls(doFetch)[1][0]).toBe(`${URI}/v1/rest/query`);
    expect(`${JSON.stringify(result)}${logged}`).not.toContain(TOKEN);
    expect(`${JSON.stringify(result)}${logged}`).not.toContain(SECRET);

    const refusedAtOnce = fetchOf(tokenAnswer());
    expect(await runCapacityOperations({ model: 'nope', ...WINDOW }, SETTINGS, null, refusedAtOnce)).toMatchObject({ ok: false, code: 'bad-request' });
    expect(refusedAtOnce).not.toHaveBeenCalled();
    expect(await runCapacityOperations({ model: MODEL, ...WINDOW }, SETTINGS, null, fetchOf(refused(7000222)))).toMatchObject({ ok: false, code: 'no-token' });
    expect(operationsNotConfigured()).toMatchObject({ ok: false, code: 'not-configured', operations: [], database: '' });
  });
});

describe('the window the operations are read in', () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const iso = (ms: number) => new Date(ms).toISOString();
  /** A window of `spanMs` that ends `endsMs` after the moment the specs stand at (before it, when negative). */
  const windowEnding = (endsMs: number, spanMs = MINUTE) => ({ fromUtc: iso(NOW + endsMs - spanMs), toUtc: iso(NOW + endsMs) });
  const ask = async (window: { fromUtc: string; toUtc: string }) => {
    const doFetch = fetchOf(respond(200, operationsAnswer([])));
    const result = await readCapacityOperations({ model: MODEL, ...window }, TOKEN, TARGET, null, doFetch);
    return { result, fetched: calls(doFetch).length };
  };

  it('is read when it starts at most 24 hours ago and ends at most 5 minutes from now, the limits included', async () => {
    for (const window of [
      windowEnding(-MINUTE),
      windowEnding(0),
      windowEnding(2 * MINUTE),
      windowEnding(5 * MINUTE),
      windowEnding(-17 * HOUR, 6 * HOUR),
      { fromUtc: iso(NOW - 24 * HOUR), toUtc: iso(NOW - 24 * HOUR + MINUTE) },
    ]) {
      const { result, fetched } = await ask(window);
      expect(result, JSON.stringify(window)).toMatchObject({ ok: true, operations: [] });
      expect(fetched, JSON.stringify(window)).toBe(1);
    }
  });

  it('is refused, without a call to the database, when it starts more than 24 hours ago, even when most of it is inside', async () => {
    for (const window of [
      { fromUtc: iso(NOW - 24 * HOUR - 1), toUtc: iso(NOW - 24 * HOUR + MINUTE) },
      { fromUtc: iso(NOW - 24 * HOUR - 1), toUtc: iso(NOW - 19 * HOUR) },
      windowEnding(-3 * 24 * HOUR),
      windowEnding(-30 * 24 * HOUR, 6 * HOUR),
    ]) {
      const { result, fetched } = await ask(window);
      expect(result, JSON.stringify(window)).toMatchObject({ ok: false, code: 'bad-request', operations: [] });
      expect(result.message).toContain('starts more than 24 hours ago');
      expect(fetched).toBe(0);
    }
  });

  it('is refused, without a call to the database, when it ends more than 5 minutes from now', async () => {
    for (const window of [
      { fromUtc: iso(NOW + 5 * MINUTE - MINUTE), toUtc: iso(NOW + 5 * MINUTE + 1) },
      windowEnding(HOUR),
      windowEnding(3 * 24 * HOUR, 6 * HOUR),
    ]) {
      const { result, fetched } = await ask(window);
      expect(result, JSON.stringify(window)).toMatchObject({ ok: false, code: 'bad-request', operations: [] });
      expect(result.message).toContain('ends more than 5 minutes after');
      expect(fetched).toBe(0);
    }
  });

  it('is told apart from a window that is not two real moments, which keeps its own message', async () => {
    const { result } = await ask({ fromUtc: iso(NOW - 3 * 24 * HOUR), toUtc: iso(NOW - 3 * 24 * HOUR + 7 * HOUR) });
    expect(result).toMatchObject({ ok: false, code: 'bad-request' });
    expect(result.message).toContain('at most 6 hours apart');
  });

  it('is refused before the service principal signs in', async () => {
    const doFetch = fetchOf(tokenAnswer());
    expect(await runCapacityOperations({ model: MODEL, ...windowEnding(-2 * 24 * HOUR) }, SETTINGS, null, doFetch)).toMatchObject({ ok: false, code: 'bad-request' });
    expect(await runCapacityOperations({ model: MODEL, ...windowEnding(HOUR) }, SETTINGS, null, doFetch)).toMatchObject({ ok: false, code: 'bad-request' });
    expect(doFetch).not.toHaveBeenCalled();
  });

  it('is judged by the clock of the host when no moment is given', async () => {
    const now = Date.now();
    const doFetch = fetchOf(respond(200, operationsAnswer([])));
    const recent = { model: MODEL, fromUtc: iso(now - 2 * MINUTE), toUtc: iso(now - MINUTE) };
    expect(await readCapacityOperationsAt(recent, TOKEN, TARGET, ALL_MODELS, doFetch)).toMatchObject({ ok: true });
    const old = { model: MODEL, fromUtc: iso(now - 25 * HOUR), toUtc: iso(now - 25 * HOUR + MINUTE) };
    expect(await readCapacityOperationsAt(old, TOKEN, TARGET, ALL_MODELS, doFetch)).toMatchObject({ ok: false, code: 'bad-request' });
    expect(calls(doFetch)).toHaveLength(1);
  });
});

describe('operationsWindowProblem', () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const iso = (ms: number) => new Date(ms).toISOString();

  it.each([
    ['ends now', NOW - MINUTE, NOW, null],
    ['starts exactly 24 hours ago', NOW - 24 * HOUR, NOW - 24 * HOUR + MINUTE, null],
    ['starts a millisecond before that', NOW - 24 * HOUR - 1, NOW - 24 * HOUR + MINUTE, 'too-old'],
    ['starts a millisecond after that', NOW - 24 * HOUR + 1, NOW - 24 * HOUR + MINUTE, null],
    ['ends exactly 5 minutes from now', NOW + 4 * MINUTE, NOW + 5 * MINUTE, null],
    ['ends a millisecond after that', NOW + 4 * MINUTE, NOW + 5 * MINUTE + 1, 'too-late'],
    ['ends a millisecond before that', NOW + 4 * MINUTE, NOW + 5 * MINUTE - 1, null],
    ['starts in the future and ends in the future', NOW + HOUR, NOW + 2 * HOUR, 'too-late'],
    ['is empty', NOW - MINUTE, NOW - MINUTE, 'invalid'],
    ['ends before it starts', NOW, NOW - MINUTE, 'invalid'],
    ['is 6 hours long', NOW - 6 * HOUR, NOW, null],
    ['is a millisecond longer', NOW - 6 * HOUR - 1, NOW, 'invalid'],
    ['is too long and too old: the moments come first', NOW - 3 * 24 * HOUR, NOW - 2 * 24 * HOUR, 'invalid'],
  ] as const)('a window that %s', (_name, from, to, problem) => {
    expect(operationsWindowProblem({ fromUtc: iso(from), toUtc: iso(to) }, NOW)).toBe(problem);
  });

  it('refuses what is not two real moments, and every window when the clock is not a number', () => {
    for (const window of [
      { fromUtc: 'yesterday', toUtc: iso(NOW) },
      { fromUtc: iso(NOW - MINUTE), toUtc: '2026-02-30T13:21:00Z' },
      { fromUtc: undefined as unknown as string, toUtc: iso(NOW) },
      undefined as unknown as { fromUtc: string; toUtc: string },
    ]) {
      expect(operationsWindowProblem(window, NOW)).toBe('invalid');
    }
    const recent = { fromUtc: iso(NOW - MINUTE), toUtc: iso(NOW) };
    for (const broken of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(operationsWindowProblem(recent, broken), String(broken)).not.toBeNull();
    }
  });
});
