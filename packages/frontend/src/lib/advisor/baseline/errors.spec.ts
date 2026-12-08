import { describe, expect, it } from 'vitest';

import { BaselineQueryError, CREDENTIAL_REMEDY, classifyError, diagnose, errorFromQueryResult, isAbortError } from './errors';

const TOKEN = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.payload.signature';

describe('error mapping', () => {
  it('explains an expired data source sign-in, whichever way the model reports it', () => {
    const byCode = {
      category: 'api',
      code: 'DatasetExecuteQueriesError',
      message: 'Failed to execute the DAX query.',
      details: '{"error":{"pbi.error":{"details":[{"code":"AnalysisServicesErrorCode","detail":{"value":"3242524690"}}]}}}',
    };
    const byAad = { category: 'api', message: `AADSTS700082: The refresh token has expired due to inactivity. ${TOKEN}` };
    const byDmts = { message: 'DMTS_OAuthTokenRefreshFailedError for data source CapacityMetricsCES' };

    for (const error of [byCode, byAad, byDmts]) {
      const failure = classifyError(error, 'capacity-metrics');
      expect(failure).toEqual({
        ok: false,
        code: 'unavailable',
        message: 'The Capacity Metrics model cannot read its data: the sign-in to its data source has expired.',
        remedy: CREDENTIAL_REMEDY,
      });
    }
    expect(CREDENTIAL_REMEDY).toBe(
      "Sign in again to the model's data source: Fabric > the model's Settings > Data source credentials, then refresh it."
    );
    expect(classifyError(byAad, 'fuam').message).toBe('The FUAM model cannot read its data: the sign-in to its data source has expired.');
  });

  it('treats the generic engine failure as the same problem for the Capacity Metrics model only', () => {
    const generic = { category: 'api', code: 'DatasetExecuteQueriesError', message: 'Failed to execute the DAX query.' };
    const metrics = classifyError(generic, 'capacity-metrics');
    expect(metrics.code).toBe('unavailable');
    expect(metrics.remedy).toBe(CREDENTIAL_REMEDY);
    expect(classifyError(generic, 'fuam').code).toBe('error');
  });

  it('tells a capacity over its limits from an expired sign-in, though the engine answers with the same code', () => {
    // Read on 2026-11-15 from a test capacity (F8) that hosts the Capacity Metrics model, while it was throttled.
    const throttled = {
      category: 'api',
      code: 'DatasetExecuteQueriesError',
      message: 'Failed to execute the DAX query.',
      details:
        '{"error":{"pbi.error":{"details":[{"code":"DetailsMessage","detail":{"type":1,"value":"Unable to complete the action because your organization\'s Fabric compute capacity has exceeded its limits. Try again later."}},{"code":"AnalysisServicesErrorCode","detail":{"type":1,"value":"3238789217"}}]}}}',
    };
    const failure = classifyError(throttled, 'capacity-metrics');
    expect(failure).toMatchObject({ ok: false, code: 'unavailable', message: 'The capacity that hosts the Capacity Metrics model is over its limits (throttled), so Fabric refused the read.' });
    expect(failure.ok === false && failure.remedy).toMatch(/Wait a few minutes/);
    expect(failure.ok === false && failure.remedy).not.toBe(CREDENTIAL_REMEDY);
    // By the engine's code alone, and in the words of the message alone.
    expect(classifyError({ category: 'api', code: 'DatasetExecuteQueriesError', details: '3238789217' }, 'capacity-metrics').message).toMatch(/over its limits/);
    expect(classifyError(new Error('Your capacity is throttled.'), 'fuam').message).toBe('The capacity that hosts the FUAM model is over its limits (throttled), so Fabric refused the read.');
  });

  it('tells a model that could not be opened from an expired sign-in', () => {
    // Read on 2026-11-16 from the Capacity Metrics model of a test capacity, once its throttling had cleared and before the model answered again.
    const notOpened = {
      category: 'api',
      code: 'DatasetExecuteQueriesError',
      message: 'Failed to execute the DAX query.',
      details: '{"error":{"pbi.error":{"details":[{"code":"DetailsMessage","detail":{"type":1,"value":"Failed to open the MSOLAP connection."}},{"code":"AnalysisServicesErrorCode","detail":{"type":1,"value":"0"}}]}}}',
    };
    const failure = classifyError(notOpened, 'capacity-metrics');
    expect(failure).toMatchObject({ ok: false, code: 'unavailable', message: 'Fabric could not open the Capacity Metrics model to read it.' });
    expect(failure.ok === false && failure.remedy).toMatch(/Try again in a few minutes/);
    expect(failure.ok === false && failure.remedy).not.toBe(CREDENTIAL_REMEDY);
    expect(classifyError(notOpened, 'fuam').message).toBe('Fabric could not open the FUAM model to read it.');
  });

  it('maps refused access to no-permission', () => {
    for (const error of [
      Object.assign(new Error('Request failed'), { status: 403 }),
      { category: 'api', code: '403', message: 'x' },
      { category: 'api', code: 'PowerBINotAuthorizedException', message: 'x' },
      { category: 'api', message: 'The caller does not have access to the semantic model.' },
      new Error('Forbidden'),
    ]) {
      const failure = classifyError(error, 'fuam');
      expect(failure.code).toBe('no-permission');
      expect(failure.message).toBe('You do not have permission to query the FUAM model.');
      expect(failure.remedy).toMatch(/Build permission/);
    }
  });

  it('tells a rejected sign-in from a missing permission', () => {
    for (const error of [Object.assign(new Error('Request failed'), { status: 401 }), { category: 'api', code: '401', message: '' }]) {
      expect(classifyError(error, 'capacity-metrics')).toEqual({
        ok: false,
        code: 'no-permission',
        message: 'Your sign-in was not accepted by the Capacity Metrics model.',
        remedy:
          'Sign out of the app and sign in again. If it keeps failing, ask the owner of the model for Build permission on it.',
      });
    }
  });

  it('maps an unreachable model to unavailable', () => {
    for (const error of [
      { category: 'network', message: 'dns' },
      Object.assign(new Error('x'), { status: 503 }),
      Object.assign(new Error('x'), { status: 429 }),
      Object.assign(new Error('x'), { status: 404 }),
      new TypeError('Failed to fetch'),
      new Error('The operation timed out'),
    ]) {
      const failure = classifyError(error, 'capacity-metrics');
      expect(failure.code).toBe('unavailable');
      expect(failure.message).toBe('The Capacity Metrics model could not be reached.');
      expect(failure.remedy).toMatch(/Try again/);
    }
  });

  it('reads a status that is on the cause', () => {
    const wrapped = new Error('wrapped', { cause: Object.assign(new Error('inner'), { status: 403 }) });
    expect(classifyError(wrapped, 'fuam').code).toBe('no-permission');
  });

  it('tells a paused capacity from an unreachable model', () => {
    const failure = classifyError({ category: 'api', message: 'The capacity is paused.' }, 'fuam');
    expect(failure).toMatchObject({ code: 'unavailable', message: 'The capacity that hosts the FUAM model is paused.' });
    expect(failure.ok === false && failure.remedy).toMatch(/Resume/);
  });

  it('says so when the app has no connector for the model', () => {
    const missing = Object.assign(new Error('Connector "fuamcore" was accessed but has no configuration.'), { code: 'UNKNOWN_CONNECTOR' });
    expect(classifyError(missing, 'fuam')).toEqual({
      ok: false,
      code: 'error',
      message: 'This app is not connected to the FUAM model.',
      remedy: 'Ask the app owner to add the connector to rayfin.yml and publish the app again.',
    });
  });

  it('says so when the deployed app answers that rayfin.yml does not declare the connector (HTTP 404, not an unreachable model)', () => {
    const refused = Object.assign(
      new Error("Connector 'fuamcore' is not declared in this project's rayfin.config.yaml. Add it to the project settings, then redeploy."),
      { name: 'NetworkError', status: 404, serverErrorCode: 'CONNECTOR_NOT_FOUND' }
    );
    expect(classifyError(refused, 'fuam')).toEqual({
      ok: false,
      code: 'error',
      message: 'This app is not connected to the FUAM model.',
      remedy: 'Ask the app owner to add the connector to rayfin.yml and publish the app again.',
    });

    // The code alone is enough when the message carries only the status.
    const codeOnly = Object.assign(new Error('HTTP Error 404'), { status: 404, serverErrorCode: 'CONNECTOR_NOT_FOUND' });
    expect(classifyError(codeOnly, 'capacity-metrics')).toMatchObject({ code: 'error', message: 'This app is not connected to the Capacity Metrics model.' });

    // Any other 404 is still a model that cannot be reached.
    expect(classifyError(Object.assign(new Error('HTTP Error 404'), { status: 404 }), 'fuam')).toMatchObject({ code: 'unavailable' });
  });

  it('explains a query the model could not run, and a result that was too large', () => {
    const query = classifyError({ category: 'query', message: "Failed to resolve name 'capacity_metrics_by_timepoint'" }, 'fuam');
    expect(query.code).toBe('error');
    expect(query.ok === false && query.message).toMatch(/tables or measures may differ/);
    expect(query.ok === false && query.message).not.toMatch(/capacity_metrics_by_timepoint/);

    const overflow = classifyError({ category: 'overflow', message: 'More than 1000000 rows in a query result' }, 'fuam');
    expect(overflow).toMatchObject({ code: 'error', message: 'The FUAM model returned more data than the app can read in one query.' });
  });

  it('never carries the raw payload, ids or tokens into what the admin reads', () => {
    const error = {
      category: 'api',
      code: 'SomethingElse',
      message: `Bearer ${TOKEN} rejected for workspace fab1c01b-0000-4000-8000-00000000001b`,
      details: `{"authorization":"${TOKEN}"}`,
    };
    for (const source of ['capacity-metrics', 'fuam'] as const) {
      const failure = classifyError(error, source);
      expect(JSON.stringify(failure)).not.toContain(TOKEN);
      expect(JSON.stringify(failure)).not.toContain('fab1c01b');
    }
    expect(classifyError(error, 'fuam')).toEqual({ ok: false, code: 'error', message: 'Reading the load failed.', remedy: null });
  });

  it('keeps what a connector result turns into, and passes typed errors through', () => {
    const typed = errorFromQueryResult({ category: 'api', message: 'Failed to execute the DAX query.', details: '3242524690' }, 'capacity-metrics');
    expect(typed).toBeInstanceOf(BaselineQueryError);
    expect(typed.kind).toBe('unavailable');
    expect(typed.remedy).toBe(CREDENTIAL_REMEDY);
    expect(classifyError(typed, 'fuam')).toEqual({ ok: false, code: 'unavailable', message: typed.message, remedy: typed.remedy });
  });

  it('recognizes a cancelled read', () => {
    const abort = new DOMException('stop', 'AbortError');
    expect(isAbortError(abort)).toBe(true);
    expect(isAbortError(new Error('x'))).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(diagnose(abort, 'fuam')).toEqual({ kind: 'error', message: 'The read was cancelled.', remedy: null });
  });
});
