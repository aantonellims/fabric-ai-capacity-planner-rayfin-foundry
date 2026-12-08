import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { FABRIC_IQ_TIMEOUT_MS, createFabricIqCaller, normalizeOutcome, runTool, safeMessage, type FabricIqOutcome } from './caller';
import { FIXTURES } from './fixtures';
import { SUGGESTIONS_BLOCK, summaryText } from './fixtures/synthetic';

const invoke = vi.fn();
let clientFailure: unknown = null;
let clientLoads = 0;

vi.mock('@/lib/rayfin-client', () => ({
  getRayfinClient: () => {
    clientLoads++;
    return clientFailure ? Promise.reject(clientFailure) : Promise.resolve({ functions: { fabricIq: { invoke } } });
  },
}));

const answer = (text: string, truncated = false) => ({ ok: true, code: '', message: '', text, truncated });

const rejection = async (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (error: unknown) => error
  );

describe('createFabricIqCaller', () => {
  beforeEach(() => {
    invoke.mockReset();
    clientFailure = null;
    clientLoads = 0;
  });

  it('calls the fabricIq function with the tool, the arguments as JSON and a timeout above the server limit', async () => {
    invoke.mockResolvedValue(answer('hello'));
    const outcome = await createFabricIqCaller()('DiscoverArtifacts', { searchQuery: 'sales' });
    expect(outcome).toEqual({ ok: true, text: 'hello', truncated: false });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      { request: { tool: 'DiscoverArtifacts', argsJson: '{"searchQuery":"sales"}' } },
      { timeoutMs: FABRIC_IQ_TIMEOUT_MS }
    );
    expect(FABRIC_IQ_TIMEOUT_MS).toBeGreaterThan(120_000);
  });

  it('reports a truncated answer', async () => {
    invoke.mockResolvedValue(answer('{"cut', true));
    expect(await createFabricIqCaller()('GetSemanticModelSchema', {})).toEqual({ ok: true, text: '{"cut', truncated: true });
  });

  it('loads the Rayfin client once for calls that start together, as the lookups of several ids do', async () => {
    invoke.mockResolvedValue(answer('x'));
    const call = createFabricIqCaller();
    const outcomes = await Promise.all([call('A', {}), call('B', {}), call('C', {})]);
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(clientLoads).toBe(1);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('tries to load the client again after a load that failed', async () => {
    const call = createFabricIqCaller();
    clientFailure = new Error('config not ready');
    expect((await call('A', {})).ok).toBe(false);
    clientFailure = null;
    invoke.mockResolvedValue(answer('x'));
    expect(await call('A', {})).toEqual({ ok: true, text: 'x', truncated: false });
    expect(clientLoads).toBe(2);
  });

  describe('summaryOnly', () => {
    const args = { artifactId: 'x', daxQueries: ['EVALUATE ROW("a", 1)'], maxRows: 50 };

    it('is passed to the function on every ExecuteQuery call when asked for', async () => {
      invoke.mockResolvedValue(answer(summaryText(1, ['a'])));
      const call = createFabricIqCaller({ summaryOnly: true });
      await call('ExecuteQuery', args);
      await call('ExecuteQuery', args);
      expect(invoke).toHaveBeenCalledTimes(2);
      for (const [input] of invoke.mock.calls) {
        expect(input).toEqual({ request: { tool: 'ExecuteQuery', argsJson: JSON.stringify(args), summaryOnly: true } });
      }
    });

    it('is not sent for the other tools, which ignore it', async () => {
      invoke.mockResolvedValue(answer('{}'));
      const call = createFabricIqCaller({ summaryOnly: true });
      await call('GetSemanticModelSchema', { artifactId: 'x' });
      await call('ValueSearch', { artifactId: 'x', searchTerms: ['a'] });
      for (const [input] of invoke.mock.calls) expect(input.request).not.toHaveProperty('summaryOnly');
    });

    it('is off by default, so the metadata queries of inspectModel get their rows', async () => {
      invoke.mockResolvedValue(answer('{}'));
      await createFabricIqCaller()('ExecuteQuery', args);
      await createFabricIqCaller({})('ExecuteQuery', args);
      await createFabricIqCaller({ summaryOnly: false })('ExecuteQuery', args);
      for (const [input] of invoke.mock.calls) expect(input.request).not.toHaveProperty('summaryOnly');
    });

    it('hands the summary text on as a success', async () => {
      invoke.mockResolvedValue(answer(summaryText(12, ['Year', 'Total'])));
      const outcome = normalizeOutcome(await createFabricIqCaller({ summaryOnly: true })('ExecuteQuery', args));
      expect(outcome).toEqual({ ok: true, text: '{"rows":12,"columns":["Year","Total"]}', truncated: false });
    });
  });

  it('turns a refused call into a failed outcome with the function code and a clean message', async () => {
    invoke.mockResolvedValue({
      ok: false,
      code: 'no-permission',
      message: 'The app identity cannot use Fabric IQ.\nRootActivityId: fab1c013-0000-4000-8000-000000000013',
      text: '',
      truncated: false,
    });
    expect(await createFabricIqCaller()('DiscoverArtifacts', { searchQuery: 'x' })).toEqual({
      ok: false,
      code: 'no-permission',
      message: 'The app identity cannot use Fabric IQ.',
    });
  });

  it('gives a refused call without a code the code tool_error', async () => {
    invoke.mockResolvedValue({ ok: false, code: '', message: '', text: '', truncated: false });
    expect(await createFabricIqCaller()('ValueSearch', {})).toEqual({
      ok: false,
      code: 'tool_error',
      message: 'Fabric IQ reported an error.',
    });
  });

  it.each([
    ['an answer that is not an object', undefined],
    ['an answer without ok', { text: 'x' }],
    ['a text answer', 'hello'],
  ])('turns %s into a failed outcome', async (_name, value) => {
    invoke.mockResolvedValue(value);
    const outcome = await createFabricIqCaller()('ValueSearch', {});
    expect(outcome).toEqual({ ok: false, code: 'tool_error', message: 'Fabric IQ sent an answer the app could not read.' });
  });

  describe('transport errors', () => {
    it('become unavailable and never echo what was thrown', async () => {
      invoke.mockRejectedValue(new Error('POST https://secret.example/fabric?token=abc failed'));
      const outcome = await createFabricIqCaller()('DiscoverArtifacts', { searchQuery: 'x' });
      expect(outcome).toEqual({ ok: false, code: 'unavailable', message: 'Fabric IQ could not be reached.' });
      expect(JSON.stringify(outcome)).not.toContain('secret');
    });

    it('say when the call timed out', async () => {
      invoke.mockRejectedValue(Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' }));
      expect(await createFabricIqCaller()('DiscoverArtifacts', {})).toEqual({
        ok: false,
        code: 'unavailable',
        message: 'Fabric IQ took too long to answer.',
      });
    });

    it('say when the network is down', async () => {
      invoke.mockRejectedValue(new TypeError('Failed to fetch'));
      const outcome = await createFabricIqCaller()('DiscoverArtifacts', {});
      expect(outcome.ok).toBe(false);
      expect(outcome.ok === false && outcome.message).toMatch(/could not be reached.*connection/);
    });

    it('say when the Rayfin client is not configured', async () => {
      clientFailure = Object.assign(new Error('Missing required Rayfin configuration: apiUrl'), { name: 'MissingRayfinConfigError' });
      expect(await createFabricIqCaller()('DiscoverArtifacts', {})).toEqual({
        ok: false,
        code: 'unavailable',
        message: 'Fabric IQ is not available in this environment.',
      });
      expect(invoke).not.toHaveBeenCalled();
    });
  });

  describe('a bridge that is busy', () => {
    const busy = { ok: false, code: 'rate_limited', message: 'Fabric IQ is busy. Try again in a few seconds.', text: '', truncated: false };

    it('is asked again, and the answer of the later try is the answer', async () => {
      invoke.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy).mockResolvedValue(answer('there'));
      const outcome = await createFabricIqCaller({ busyWaitsMs: [0, 0, 0] })('ExecuteQuery', { q: 1 });
      expect(outcome).toEqual({ ok: true, text: 'there', truncated: false });
      expect(invoke).toHaveBeenCalledTimes(3);
    });

    it('is given up on after the waits are used, with the busy refusal', async () => {
      invoke.mockResolvedValue(busy);
      const outcome = await createFabricIqCaller({ busyWaitsMs: [0, 0] })('ExecuteQuery', {});
      expect(outcome).toEqual({ ok: false, code: 'rate_limited', message: 'Fabric IQ is busy. Try again in a few seconds.' });
      expect(invoke).toHaveBeenCalledTimes(3);
    });

    it('is the only refusal asked again: another failure is the answer at once', async () => {
      invoke.mockResolvedValue({ ok: false, code: 'tool_error', message: 'DAX query syntax error: x', text: '', truncated: false });
      const outcome = await createFabricIqCaller({ busyWaitsMs: [0, 0, 0] })('ExecuteQuery', {});
      expect(outcome.ok === false && outcome.code).toBe('tool_error');
      expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('can be stopped while it waits', async () => {
      invoke.mockResolvedValue(busy);
      const controller = new AbortController();
      const pending = rejection(createFabricIqCaller({ busyWaitsMs: [60_000] })('ExecuteQuery', {}, controller.signal));
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
      controller.abort();
      expect(await pending).toMatchObject({ name: 'AbortError' });
      expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('waits 3, 6, 12, 30, 60 and 60 seconds by default: long enough for the bridge to lift a block of two minutes', async () => {
      const { BUSY_WAITS_MS } = await import('./caller');
      expect(BUSY_WAITS_MS).toEqual([3_000, 6_000, 12_000, 30_000, 60_000, 60_000]);
      expect(BUSY_WAITS_MS.reduce((sum, wait) => sum + wait, 0)).toBeGreaterThan(130_000);
    });
  });

  it('uses the way of reaching the bridge a host gives it, with no Rayfin client', async () => {
    const own = vi.fn().mockResolvedValue(answer('from the host'));
    const outcome = await createFabricIqCaller({ invoke: own, summaryOnly: true })('ExecuteQuery', { q: 1 });
    expect(outcome).toEqual({ ok: true, text: 'from the host', truncated: false });
    expect(own).toHaveBeenCalledWith({ tool: 'ExecuteQuery', argsJson: '{"q":1}', summaryOnly: true }, { timeoutMs: FABRIC_IQ_TIMEOUT_MS });
    expect(clientLoads).toBe(0);
  });

  describe('cancellation', () => {
    it('rejects with an AbortError, without calling, when the signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      const error = await rejection(createFabricIqCaller()('DiscoverArtifacts', {}, controller.signal));
      expect(error).toMatchObject({ name: 'AbortError' });
      expect(invoke).not.toHaveBeenCalled();
    });

    it('rejects with an AbortError when the signal aborts during the call', async () => {
      invoke.mockReturnValue(new Promise(() => undefined));
      const controller = new AbortController();
      const pending = rejection(createFabricIqCaller()('ExecuteQuery', {}, controller.signal));
      await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
      controller.abort();
      expect(await pending).toMatchObject({ name: 'AbortError' });
    });

    it('does not abort a call that finished before the signal did', async () => {
      invoke.mockResolvedValue(answer('done'));
      const controller = new AbortController();
      const outcome = await createFabricIqCaller()('DiscoverArtifacts', {}, controller.signal);
      controller.abort();
      expect(outcome).toEqual({ ok: true, text: 'done', truncated: false });
    });
  });

  describe('logging', () => {
    let spies: MockInstance[] = [];
    beforeEach(() => {
      spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(() => undefined)
      );
    });
    afterEach(() => spies.forEach((spy) => spy.mockRestore()));

    it('never logs the arguments or the answers', async () => {
      invoke.mockResolvedValueOnce(answer('{"rows":1,"columns":["Secret column"]}'));
      invoke.mockRejectedValueOnce(new Error('Secret DAX failed'));
      const call = createFabricIqCaller({ summaryOnly: true });
      await call('ExecuteQuery', { daxQueries: ['EVALUATE Secret'] });
      await call('ExecuteQuery', { daxQueries: ['EVALUATE Secret'] });
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    });
  });
});

describe('normalizeOutcome', () => {
  const ok = (text: string): Extract<FabricIqOutcome, { ok: true }> => ({ ok: true, text, truncated: false });
  const failure = (outcome: FabricIqOutcome) => {
    if (outcome.ok) throw new Error('expected a failed outcome');
    return outcome;
  };

  describe('answers that are really errors (real captures)', () => {
    it('turns the text of a DAX error into a tool_error with the first line only', () => {
      const outcome = failure(normalizeOutcome(ok(FIXTURES.executeError)));
      expect(outcome.code).toBe('tool_error');
      expect(outcome.message).toBe(
        "DAX query syntax error: Query (1, 10) Failed to resolve name 'NoSuchTable'. It is not a valid table, variable, or function name."
      );
      expect(outcome.message).not.toContain('\n');
      expect(outcome.message).not.toContain('Additional parser');
    });

    it('turns Status "error" JSON into a tool_error without ids or the activity id', () => {
      const outcome = failure(normalizeOutcome(ok(FIXTURES.schemaBadArtifact)));
      expect(outcome.code).toBe('tool_error');
      expect(outcome.message).toBe("The 'ArtifactId' parameter must be a valid non-empty GUID. Received: '<id>'.");
      expect(outcome.message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);
      expect(outcome.message).not.toContain('RootActivityId');
    });

    it.each([
      ['discoverArtifacts'],
      ['discoverFuamModels'],
      ['discoverNothingMatches'],
      ['schemaCapacityMetrics'],
      ['schemaSmallModel'],
      ['schemaWithInstructions'],
      ['executeMetadata'],
      ['executeMetadataDirectLake'],
      ['valueSearch'],
      ['valueSearchMatches'],
    ] as const)('leaves the real answer %s alone', (name) => {
      const input = ok(FIXTURES[name]);
      expect(normalizeOutcome(input)).toBe(input);
    });

    it('leaves an answer alone when only some of its queries failed', () => {
      const input = ok(FIXTURES.executeMultiError);
      expect(input.text).toContain('DAX query syntax error');
      expect(normalizeOutcome(input)).toBe(input);
    });

    it('leaves the answer alone when the first of several queries failed and the others answered', () => {
      const lines = FIXTURES.executeMetadata.split('\n');
      const input = ok([FIXTURES.executeError, ...lines.slice(1)].join('\n'));
      expect(normalizeOutcome(input)).toBe(input);
    });

    it('leaves an answer alone when the server added advice on the DAX after it, which is text and not an error', () => {
      for (const text of [
        `${FIXTURES.demoExecuteMetadata}\n${SUGGESTIONS_BLOCK}`,
        `${FIXTURES.demoExecuteMetadata.split('\n')[3]}\n${SUGGESTIONS_BLOCK}`,
      ]) {
        const input = ok(text);
        expect(normalizeOutcome(input)).toBe(input);
      }
    });

    it('fails an answer in which every query failed', () => {
      const outcome = failure(normalizeOutcome(ok(`${FIXTURES.executeError}\n${FIXTURES.schemaBadArtifact}`)));
      expect(outcome.code).toBe('tool_error');
      expect(outcome.message).toContain('Failed to resolve name');
    });
  });

  describe('summary answers of a summary-only caller', () => {
    it('are successes', () => {
      for (const text of [summaryText(3, ['a', 'b']), summaryText(0, []), summaryText(100, ['Error', 'Status'])]) {
        const input = ok(text);
        expect(normalizeOutcome(input)).toBe(input);
      }
    });

    it('are successes when there is one per query', () => {
      const input = ok([summaryText(1, ['a']), summaryText(20, ['b', 'c'])].join('\n'));
      expect(normalizeOutcome(input)).toBe(input);
    });

    it('stay a success next to the error text of a query that failed, and a failure when all failed', () => {
      const mixed = ok([summaryText(1, ['a']), 'DAX query syntax error: DAX query execution failed: Query (1, 10) bad'].join('\n'));
      expect(normalizeOutcome(mixed)).toBe(mixed);
      const failed = failure(normalizeOutcome(ok('DAX query syntax error: DAX query execution failed: Query (1, 10) bad')));
      expect(failed).toEqual({ ok: false, code: 'tool_error', message: 'DAX query syntax error: Query (1, 10) bad' });
    });

    it('read the fixed words of the bridge for a query that failed as a failure, whether it came as the answer or as the refusal of the call', () => {
      // QUERY_FAILED of the fabricIq function: the bridge gives no engine message for a query that reads data.
      const message = 'DAX query failed. The app does not return the details of a failed query that reads data.';
      const mixed = ok([summaryText(1, ['a']), message].join('\n'));
      expect(normalizeOutcome(mixed)).toBe(mixed);
      expect(failure(normalizeOutcome(ok(message)))).toEqual({ ok: false, code: 'tool_error', message });
      expect(failure(normalizeOutcome({ ok: false, code: 'tool_error', message }))).toEqual({ ok: false, code: 'tool_error', message });
    });

    it('fail when the bridge cut a JSON error at 300 characters (it cuts what it cannot summarize)', () => {
      const cut = FIXTURES.schemaBadArtifact.slice(0, 300);
      expect(() => JSON.parse(cut)).toThrow();
      const outcome = failure(normalizeOutcome(ok(cut)));
      expect(outcome.code).toBe('tool_error');
      expect(outcome.message).toBe("The 'ArtifactId' parameter must be a valid non-empty GUID. Received: '<id>'.");
    });

    it('stay a success when the bridge cut a result that is not an error', () => {
      const cut = FIXTURES.executeMetadata.split('\n')[0].slice(0, 300);
      expect(() => JSON.parse(cut)).toThrow();
      const input = ok(cut);
      expect(normalizeOutcome(input)).toBe(input);
    });
  });

  describe('permission errors', () => {
    it.each([
      ['an HTTP status of 403', '{"Status":"error","Error":{"Code":"Whatever","HttpStatusCode":403,"Message":"No."}}'],
      ['a Forbidden code', '{"Status":"error","Error":{"Code":"Forbidden","HttpStatusCode":400,"Message":"No."}}'],
      ['an Unauthorized code', '{"Error":{"Code":"UnauthorizedAccess","Message":"No."}}'],
      ['plain text that says unauthorized', 'Unauthorized: the caller cannot read this model.'],
      ['plain text that says there is no permission', 'You do not have permission to read this semantic model.'],
      ['a cut JSON error with a 403', '{"Answer":"No.","Status":"error","Error":{"Code":"X","HttpStatusCode":403,"Mess'],
    ])('map %s to no-permission', (_name, text) => {
      expect(failure(normalizeOutcome(ok(text))).code).toBe('no-permission');
    });

    it('does not read a permission problem into a DAX error that mentions the word', () => {
      const outcome = failure(normalizeOutcome(ok("DAX query syntax error: Failed to resolve name 'Permission'.")));
      expect(outcome.code).toBe('tool_error');
    });
  });

  describe('JSON errors in other shapes', () => {
    it.each([
      ['an Error object', '{"Error":{"Message":"Model is busy."}}', 'Model is busy.'],
      ['an error string', '{"error":"Model is busy."}', 'Model is busy.'],
      ['a failed status with a message', '{"status":"failed","message":"Model is busy."}', 'Model is busy.'],
      ['an error in the execution result', '{"executionResult":{"error":{"message":"Out of memory."}}}', 'Out of memory.'],
      ['an error without a message', '{"Status":"error"}', 'Fabric IQ reported an error.'],
    ])('detects %s', (_name, text, message) => {
      expect(failure(normalizeOutcome(ok(text)))).toEqual({ ok: false, code: 'tool_error', message });
    });

    it('does not call an answer an error because a column or a value says so', () => {
      for (const text of [
        '{"executionResult":{"tables":[{"columns":[{"name":"Error","type":"String"}],"rows":[["error"]]}]}}',
        '{"Results":{"error":[{"Table":"Log","Column":"Level","Value":"error","Score":1}]}}',
        '{"artifacts":[{"Name":"Status: error"}]}',
      ]) {
        const input = ok(text);
        expect(normalizeOutcome(input)).toBe(input);
      }
    });
  });

  describe('plain text errors', () => {
    it.each([
      ['Error: the semantic model could not be loaded.', 'tool_error'],
      ['Failed to read the model.', 'tool_error'],
      ['The semantic model was not found.', 'tool_error'],
    ])('detects "%s"', (text, code) => {
      expect(failure(normalizeOutcome(ok(text))).code).toBe(code);
    });

    it('leaves the text of a JMESPath answer alone', () => {
      const input = ok('--- Query 1: schema.Tables[].Name ---\n["Metrics","Dim Dates"]\n\n--- Query 2: length(x) ---\n2');
      expect(normalizeOutcome(input)).toBe(input);
    });

    it('leaves a long text alone: it is for the parser to judge', () => {
      const input = ok(`Error: ${'x'.repeat(700)}`);
      expect(normalizeOutcome(input)).toBe(input);
    });
  });

  it('turns an empty or blank answer into a tool_error', () => {
    for (const text of ['', '   \n  ']) {
      expect(normalizeOutcome(ok(text))).toEqual({ ok: false, code: 'tool_error', message: 'Fabric IQ returned an empty answer.' });
    }
  });

  it('ignores a byte order mark in front of the JSON', () => {
    const input = ok(`\uFEFF${summaryText(1, ['a'])}`);
    expect(normalizeOutcome(input)).toBe(input);
    expect(failure(normalizeOutcome(ok(`\uFEFF${FIXTURES.schemaBadArtifact}`))).code).toBe('tool_error');
  });

  it('cleans the message of a failed outcome and keeps its code', () => {
    const outcome = normalizeOutcome({
      ok: false,
      code: 'tool_error',
      message: 'Item fab1c00d-0000-4000-8000-00000000000d of ana.maria@contoso.com failed.\nsecond line',
    });
    expect(outcome).toEqual({ ok: false, code: 'tool_error', message: 'Item <id> of <user> failed.' });
  });

  it('gives a failed outcome without a code the code tool_error', () => {
    expect(normalizeOutcome({ ok: false, code: ' ', message: 'x' })).toEqual({ ok: false, code: 'tool_error', message: 'x' });
  });

  describe('items that are not there', () => {
    it.each([
      ['an HTTP status of 404', '{"Status":"error","Error":{"Code":"Whatever","HttpStatusCode":404,"Message":"Nothing here."}}', 'Nothing here.'],
      ['an ArtifactNotFound code', '{"Answer":"Gone.","Status":"error","Error":{"Code":"ArtifactNotFound","HttpStatusCode":400}}', 'Gone.'],
      ['a cut JSON error with a 404', '{"Answer":"Gone.","Status":"error","Error":{"Code":"X","HttpStatusCode":404,"Mess', 'Gone.'],
      ['a cut JSON error with a not-found code', '{"Answer":"Gone.","Status":"error","Error":{"Code":"ArtifactNotFound","Sour', 'Gone.'],
    ])('map %s to not-found, in an answer that says it is an error', (_name, text, message) => {
      expect(failure(normalizeOutcome(ok(text)))).toEqual({ ok: false, code: 'not-found', message });
    });

    it('keep a refusal a refusal when the status says so too', () => {
      const text = '{"Status":"error","Error":{"Code":"ArtifactNotFound","HttpStatusCode":403,"Message":"No."}}';
      expect(failure(normalizeOutcome(ok(text))).code).toBe('no-permission');
    });

    it('do not turn a bad argument into not-found', () => {
      expect(failure(normalizeOutcome(ok(FIXTURES.schemaBadArtifact))).code).toBe('tool_error');
    });
  });

  describe('failed outcomes that carry an error document as their message', () => {
    const failed = (code: string, message: string) => normalizeOutcome({ ok: false, code, message });

    it('read the real error of an unknown id, which the bridge cut at 300 characters', () => {
      const raw = JSON.parse(FIXTURES.bridgeResolveUnknown) as { code: string; message: string };
      expect(raw.message.length).toBeLessThanOrEqual(300);
      expect(() => JSON.parse(raw.message)).toThrow();
      expect(failed(raw.code, raw.message)).toEqual({
        ok: false,
        code: 'not-found',
        message: 'The requested artifact could not be found, or you do not have access to it.',
      });
    });

    it('read a whole error document, decode its escapes, and keep the ids out of the message', () => {
      const message =
        '{"Answer":"Power BI couldn\\u0027t process that request right now.","Status":"error","Error":{"Code":"BadRequest","HttpStatusCode":400,"Message":"Item fab1c00d-0000-4000-8000-00000000000d is not ready."}}';
      expect(failed('tool_error', message)).toEqual({ ok: false, code: 'tool_error', message: 'Item <id> is not ready.' });
      const answer = '{"Answer":"Power BI couldn\\u0027t process that request right now.","Status":"error"}';
      expect(failed('tool_error', answer)).toEqual({ ok: false, code: 'tool_error', message: "Power BI couldn't process that request right now." });
    });

    it('give a refusal reported as a generic tool error its own code', () => {
      expect(failed('tool_error', '{"Status":"error","Error":{"HttpStatusCode":403,"Message":"No."}}')).toEqual({
        ok: false,
        code: 'no-permission',
        message: 'No.',
      });
    });

    it('keep a code that is not the generic one, whatever the document says', () => {
      const notFound = '{"Status":"error","Error":{"Code":"ArtifactNotFound","HttpStatusCode":404,"Message":"Gone."}}';
      expect(failed('unavailable', notFound)).toEqual({ ok: false, code: 'unavailable', message: 'Gone.' });
      expect(failure(failed('rate_limited', notFound)).code).toBe('rate_limited');
    });

    it('leave a message that merely starts with a brace, or a document that is not an error, as it was', () => {
      expect(failed('tool_error', '{not json at all')).toEqual({ ok: false, code: 'tool_error', message: '{not json at all' });
      expect(failed('tool_error', '{"fine":true}')).toEqual({ ok: false, code: 'tool_error', message: '{"fine":true}' });
    });

    it('turn the refusal of a model that is not on the allow-list into not-allowed, with its message', () => {
      expect(failed('bad_request', 'This semantic model is not on the list of models the app may read.')).toEqual({
        ok: false,
        code: 'not-allowed',
        message: 'This semantic model is not on the list of models the app may read.',
      });
      expect(failure(failed('bad_request', 'The argument artifactId must be a GUID.')).code).toBe('bad_request');
      expect(failure(failed('tool_error', 'This semantic model is not on the list of models the app may read.')).code).toBe('tool_error');
    });

    it('are idempotent', () => {
      for (const [code, message] of [
        ['tool_error', JSON.parse(FIXTURES.bridgeResolveUnknown).message],
        ['bad_request', 'This semantic model is not on the list of models the app may read.'],
        ['rate_limited', 'Fabric IQ is busy. Try again in a few seconds.'],
      ]) {
        const once = failed(code, message);
        expect(normalizeOutcome(once)).toEqual(once);
      }
    });
  });

  it('is idempotent', () => {
    for (const text of [FIXTURES.executeError, FIXTURES.schemaBadArtifact, FIXTURES.executeMetadata, summaryText(2, ['a']), '']) {
      const once = normalizeOutcome(ok(text));
      expect(normalizeOutcome(once)).toEqual(once);
    }
  });
});

describe('safeMessage', () => {
  it('keeps the first line only', () => {
    expect(safeMessage('first line\nsecond line')).toBe('first line');
    expect(safeMessage('\n\n  padded  \nnext')).toBe('padded');
  });

  it('removes ids, activity ids and e-mail addresses', () => {
    expect(safeMessage('Cannot read fab1c00d-0000-4000-8000-00000000000d. RootActivityId: fab1c013-0000-4000-8000-000000000013')).toBe(
      'Cannot read <id>.'
    );
    expect(safeMessage('Denied for ana@contoso.com')).toBe('Denied for <user>');
  });

  it('turns control characters into spaces and collapses white space', () => {
    expect(safeMessage('a\u0007b   c\t d')).toBe('a b c d');
  });

  it('cuts a long message with an ellipsis', () => {
    const message = safeMessage('x'.repeat(500), 50);
    expect(message).toHaveLength(50);
    expect(message.endsWith('…')).toBe(true);
  });

  it('is empty for anything but text', () => {
    expect(safeMessage(undefined)).toBe('');
    expect(safeMessage(42)).toBe('');
    expect(safeMessage('   ')).toBe('');
  });
});

describe('runTool', () => {
  it('passes the tool, the arguments and the signal to the call and normalizes the answer', async () => {
    const call = vi.fn().mockResolvedValue({ ok: true, text: FIXTURES.executeError, truncated: false });
    const controller = new AbortController();
    const outcome = await runTool(call, 'ExecuteQuery', { artifactId: 'x' }, controller.signal);
    expect(call).toHaveBeenCalledWith('ExecuteQuery', { artifactId: 'x' }, controller.signal);
    expect(outcome).toMatchObject({ ok: false, code: 'tool_error' });
  });

  it('never rejects: an abort becomes the code aborted and anything else unavailable', async () => {
    const aborted = vi.fn().mockRejectedValue(new DOMException('stop', 'AbortError'));
    expect(await runTool(aborted, 'ExecuteQuery', {})).toEqual({ ok: false, code: 'aborted', message: 'The request was cancelled.' });
    const broken = vi.fn().mockRejectedValue(new Error('boom'));
    expect(await runTool(broken, 'ExecuteQuery', {})).toEqual({ ok: false, code: 'unavailable', message: 'Fabric IQ could not be reached.' });
    const empty = vi.fn().mockResolvedValue(undefined);
    expect(await runTool(empty, 'ExecuteQuery', {})).toMatchObject({ ok: false });
  });
});
