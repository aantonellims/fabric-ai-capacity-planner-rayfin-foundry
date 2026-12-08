import { describe, expect, it, vi } from 'vitest';

import { ALL_MODELS, NOT_CONFIGURED, parseAllowList } from './allow-list.js';
import {
  QUERY_FAILED,
  callFabricIq as callFabricIqWith,
  checkArguments as checkArgumentsWith,
  filterDiscovered,
  summarizeExecution,
  type FabricIqPolicy,
} from './fabric-iq.js';

const GUID = 'fab1c00d-0000-4000-8000-00000000000d';
const OTHER = 'fab1c014-0000-4000-8000-000000000014';

// Most of these tests are about what a call does once the models may be read, so they run with every model allowed.
// What the app does with no policy, or an allow-list that is not set, is under "allow-list" below.
const EVERY_MODEL: FabricIqPolicy = { allowList: ALL_MODELS };
const callFabricIq = (...[request, token, doFetch, policy = EVERY_MODEL]: Parameters<typeof callFabricIqWith>) =>
  callFabricIqWith(request, token, doFetch, policy);
const checkArguments = (tool: string, args: Record<string, unknown>, policy: FabricIqPolicy = EVERY_MODEL) => checkArgumentsWith(tool, args, policy);

describe('allow-list', () => {
  const rpc = (text: string) =>
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rpcResponse({ result: {} }, { session: 's' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(rpcResponse({ result: { content: [{ type: 'text', text }] } }));
  const CALLS: Array<[string, Record<string, unknown>]> = [
    ['DiscoverArtifacts', { searchQuery: 'sales' }],
    ['ResolveFabricItem', { fabricItemId: GUID }],
    ['GetSemanticModelSchema', { artifactId: GUID }],
    ['ValueSearch', { artifactId: GUID, searchTerms: ['a'] }],
    ['ExecuteQuery', { artifactId: GUID, daxQueries: ['EVALUATE ROW("a", 1)'], maxRows: 5 }],
    ['DatasetProperties', { artifactId: GUID, workspaceId: OTHER }],
  ];

  it('reads no model while it is not set, and says so with a code of its own', async () => {
    for (const [tool, args] of CALLS) {
      const doFetch = vi.fn<typeof fetch>();
      const result = await callFabricIq({ tool, argsJson: JSON.stringify(args) }, 't', doFetch, { allowList: NOT_CONFIGURED });
      expect(result, tool).toMatchObject({ ok: false, code: 'not-configured', text: '' });
      expect(result.message, tool).toMatch(/allow-list .* not set/);
      expect(result.message, tool).toMatch(/deployed the app.*again with the allowed models/);
      expect(doFetch, tool).not.toHaveBeenCalled();
      expect(checkArguments(tool, args, { allowList: NOT_CONFIGURED }), tool).toMatch(/allow-list .* not set/);
    }
  });

  it('is not set for a caller that gives no policy: the default reads no model', async () => {
    for (const [tool, args] of CALLS) {
      const doFetch = vi.fn<typeof fetch>();
      expect(await callFabricIqWith({ tool, argsJson: JSON.stringify(args) }, 't', doFetch), tool).toMatchObject({ ok: false, code: 'not-configured' });
      expect(doFetch, tool).not.toHaveBeenCalled();
      expect(checkArgumentsWith(tool, args), tool).toMatch(/allow-list .* not set/);
    }
  });

  it('answers a malformed call the same way while it is not set, and says nothing of the tools', async () => {
    for (const request of [{ tool: 'nope', argsJson: '{}' }, { tool: 'ExecuteQuery', argsJson: '{' }, { tool: 'ExecuteQuery', argsJson: '[]' }]) {
      const result = await callFabricIqWith(request, 't', vi.fn<typeof fetch>());
      expect(result, request.tool).toMatchObject({ ok: false, code: 'not-configured' });
      expect(result.message).not.toContain('nope');
    }
  });

  it('reads every model for the star, whichever model is asked for', async () => {
    const doFetch = rpc('{"ok":true}');
    const result = await callFabricIq({ tool: 'GetSemanticModelSchema', argsJson: JSON.stringify({ artifactId: OTHER }) }, 't', doFetch, { allowList: parseAllowList('*') });
    expect(result).toMatchObject({ ok: true, text: '{"ok":true}' });
    expect(checkArguments('ResolveFabricItem', { fabricItemId: 'https://app.powerbi.com/x' }, { allowList: ALL_MODELS })).toBeNull();
  });

  it('refuses a model that is not on the list in words the browser reads as a refusal', async () => {
    const doFetch = vi.fn<typeof fetch>();
    const result = await callFabricIq(
      { tool: 'GetSemanticModelSchema', argsJson: JSON.stringify({ artifactId: OTHER }) },
      't',
      doFetch,
      { allowList: parseAllowList(GUID) }
    );
    expect(result).toMatchObject({ ok: false, code: 'bad_request', message: 'This semantic model is not on the list of models this app may read.' });
    expect(doFetch).not.toHaveBeenCalled();
  });

  it('refuses every model, and lists none, when the value of the list holds no id', async () => {
    const policy = { allowList: parseAllowList('not a guid') };
    for (const [tool, args] of CALLS) expect(checkArguments(tool, args, policy), tool).toMatch(/allow-list .* not set/);

    const answer = JSON.stringify({ artifacts: [{ Name: 'Any', ArtifactId: GUID }], totalResults: 1 });
    const found = await callFabricIq({ tool: 'DiscoverArtifacts', argsJson: '{"searchQuery":"x"}' }, 't', rpc(answer), policy);
    expect(found).toMatchObject({ ok: false, code: 'not-configured' });
  });

  it('refuses models that are not listed, whatever the letter case', () => {
    const policy = { allowList: parseAllowList(GUID) };
    expect(checkArguments('GetSemanticModelSchema', { artifactId: GUID.toUpperCase() }, policy)).toBeNull();
    expect(checkArguments('GetSemanticModelSchema', { artifactId: OTHER }, policy)).toContain('not on the list');
    expect(checkArguments('ValueSearch', { artifactId: OTHER, searchTerms: ['a'] }, policy)).toContain('not on the list');
    expect(
      checkArguments('ExecuteQuery', { artifactId: OTHER, daxQueries: ['EVALUATE ROW("a", 1)'], maxRows: 5 }, policy)
    ).toContain('not on the list');
  });

  it('needs a guid to resolve an item when a list is set', () => {
    const policy = { allowList: parseAllowList(GUID) };
    expect(checkArguments('ResolveFabricItem', { fabricItemId: GUID }, policy)).toBeNull();
    expect(checkArguments('ResolveFabricItem', { fabricItemId: 'https://app.powerbi.com/x' }, policy)).toContain('GUID');
    expect(checkArguments('ResolveFabricItem', { fabricItemId: OTHER }, policy)).toContain('not on the list');
  });

  it('keeps only listed models in a search answer', () => {
    const answer = JSON.stringify({
      searchQuery: 'x',
      totalResults: 2,
      artifacts: [
        { Name: 'Allowed', ArtifactId: GUID.toUpperCase() },
        { Name: 'Other', ArtifactId: OTHER },
      ],
    });
    const filtered = JSON.parse(filterDiscovered(answer, new Set([GUID])) ?? '{}');
    expect(filtered.totalResults).toBe(1);
    expect(filtered.artifacts.map((a: { Name: string }) => a.Name)).toEqual(['Allowed']);
    expect(filterDiscovered('not json', new Set([GUID]))).toBeNull();
  });

  it('filters the search through callFabricIq and fails closed on an unreadable answer', async () => {
    const answer = JSON.stringify({ artifacts: [{ Name: 'Other', ArtifactId: OTHER }], totalResults: 1 });
    const make = (text: string) =>
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(rpcResponse({ result: {} }, { session: 's' }))
        .mockResolvedValueOnce(new Response(null, { status: 202 }))
        .mockResolvedValueOnce(rpcResponse({ result: { content: [{ type: 'text', text }] } }));
    const policy = { allowList: parseAllowList(GUID) };

    const ok = await callFabricIq({ tool: 'DiscoverArtifacts', argsJson: '{"searchQuery":"x"}' }, 't', make(answer), policy);
    expect(JSON.parse(ok.text).artifacts).toEqual([]);

    const bad = await callFabricIq({ tool: 'DiscoverArtifacts', argsJson: '{"searchQuery":"x"}' }, 't', make('plain text'), policy);
    expect(bad).toMatchObject({ ok: false, code: 'tool_error' });
  });
});

describe('summaryOnly', () => {
  const result = JSON.stringify({
    executionResult: { tables: [{ columns: [{ name: 'Sales', type: 'Int64' }, { name: 'Region', type: 'String' }], rows: [[1, 'EMEA'], [2, 'APAC']] }] },
  });

  it('turns a result into a row count and column names', () => {
    expect(JSON.parse(summarizeExecution(result))).toEqual({ rows: 2, columns: ['Sales', 'Region'] });
  });

  it('returns no text of the engine for a query that failed', () => {
    expect(summarizeExecution('DAX query syntax error: ' + 'x'.repeat(500))).toBe(QUERY_FAILED);
  });

  it('never returns rows through callFabricIq', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rpcResponse({ result: {} }, { session: 's' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(rpcResponse({ result: { content: [{ type: 'text', text: result }] } }));
    const out = await callFabricIq(
      {
        tool: 'ExecuteQuery',
        argsJson: JSON.stringify({ artifactId: GUID, daxQueries: ['EVALUATE ROW("a", 1)'], maxRows: 50 }),
        summaryOnly: true,
      },
      't',
      doFetch
    );
    expect(out.ok).toBe(true);
    expect(out.text).not.toContain('EMEA');
    expect(JSON.parse(out.text)).toEqual({ rows: 2, columns: ['Sales', 'Region'] });
  });
});

describe('summarizeExecution on what the engine can send', () => {
  const answer = (...rows: unknown[][]) =>
    JSON.stringify({
      executionResult: { tables: [{ columns: [{ name: 'Sales', type: 'Int64' }, { name: 'Region', type: 'String' }], rows }] },
      semanticModel: { Name: 'Model' },
    });
  const SUMMARY = '{"rows":2,"columns":["Sales","Region"]}';
  const SUGGESTION = 'Additional parser detected potential issues: [1] Query (1, 10) Name could not be resolved to a variable or table';
  const rows = answer([1, 'EMEA'], [2, 'APAC']);

  it('reduces an answer to its row count and column names, whole or one line for each query', () => {
    expect(summarizeExecution(rows)).toBe(SUMMARY);
    expect(summarizeExecution(JSON.stringify(JSON.parse(rows), null, 2))).toBe(SUMMARY);
    expect(summarizeExecution(`${rows}\r\n${answer([1, 'x'])}\n`)).toBe(`${SUMMARY}\n{"rows":1,"columns":["Sales","Region"]}`);
  });

  it('says that a query failed in fixed words, and passes on nothing of what the engine wrote', () => {
    for (const part of [
      `DAX query syntax error: DAX query execution failed: Query (1, 10) Failed to resolve name 'NoSuchTable'.\n${SUGGESTION}`,
      "Cannot convert value 'Alpha|Beta|Gamma' of type Text to type Number.",
      '{"Status":"error","Error":{"Code":"BadRequest","HttpStatusCode":400,"Message":"The ArtifactId parameter must be a valid GUID."}}',
      '{"executionResult":{"error":{"message":"Out of memory."}}}',
      '',
    ]) {
      expect(summarizeExecution(part)).toBe(QUERY_FAILED);
    }
  });

  it('says that a query failed in a line the app reads as a failed query', () => {
    // The browser tells a failed query by a line that starts "DAX query" and says it failed (`plainTextError` in the caller).
    expect(QUERY_FAILED).toMatch(/^DAX query\b/i);
    expect(QUERY_FAILED).toMatch(/\b(?:error|failed)\b/i);
  });

  it('gives one answer or one failure for each query, in the order the engine wrote them', () => {
    expect(summarizeExecution(`${rows}\nDAX query syntax error: x\n${SUGGESTION}`)).toBe(`${SUMMARY}\n${QUERY_FAILED}`);
    expect(summarizeExecution(`DAX query syntax error: x\n${SUGGESTION}\n${rows}`)).toBe(`${QUERY_FAILED}\n${SUMMARY}`);
  });

  it.each([
    ['an answer cut at 300 characters', answer(...Array.from({ length: 30 }, (_, index) => [index, `EMEA ${index}`])).slice(0, 300)],
    ['an answer cut in the middle, with the suggestions of the engine', `${rows.slice(0, 120)}\n${SUGGESTION}`],
    ['a document of another shape that holds rows', '{"results":[{"Rows":[["EMEA"]]}]}'],
    ['a document that holds no table', '{"executionResult":{"tables":[]},"rows":[["EMEA"]]}'],
    ['an answer after text on its line', `x ${rows}`],
    ['text in place of the table that is not a result', '{"executionResult":"EMEA, APAC"}'],
    ['a result with no header', JSON.stringify({ executionResult: 'Query Results:\r\n' })],
  ])('never passes on a value it cannot reduce: %s', (_name, part) => {
    const out = summarizeExecution(part);
    expect(out).toBe(QUERY_FAILED);
    for (const value of ['EMEA', 'APAC', '"x"']) expect(out).not.toContain(value);
  });

  describe('a result too big for a table, which the tool sends as CSV text', () => {
    const NOTE = '[The dataset is also available in the embedded CSV resource (file URI) for data analysis.]';
    const csv = (body: string, end = '\r\n\r\n') => JSON.stringify({ executionResult: `Query Results:\r\n${body}${end}${NOTE}\r\n`, semanticModel: { Name: 'Model' } });

    it('is a row count and the column names, and no cell', () => {
      const out = summarizeExecution(csv("'Sales'[Id],'Sales'[Customer]\r\n1,Alpha\r\n2,Beta\r\n3,Gamma"));
      expect(JSON.parse(out)).toEqual({ rows: 3, columns: ["'Sales'[Id]", "'Sales'[Customer]"] });
      for (const cell of ['Alpha', 'Beta', 'Gamma']) expect(out).not.toContain(cell);
    });

    it('counts a record once when a quoted cell holds a comma, a line break or doubled quotes', () => {
      const body = 'Name,Note\r\n"Smith, J.","line one\r\nline two"\r\n"say ""hi""\r\n",x\r\nplain,"a ""quoted"", cell"';
      expect(JSON.parse(summarizeExecution(csv(body)))).toEqual({ rows: 3, columns: ['Name', 'Note'] });
    });

    it('reads the names of a quoted header and leaves out an empty one', () => {
      expect(JSON.parse(summarizeExecution(csv('"Total, all","say ""hi""",,Last\r\n1,2,3,4')))).toEqual({ rows: 1, columns: ['Total, all', 'say "hi"', 'Last'] });
    });

    it('counts the last record whether the note about the CSV resource follows a line break or a blank line', () => {
      for (const end of ['\r\n\r\n', '\r\n', '\n\n', '\n']) {
        expect(JSON.parse(summarizeExecution(csv('k\r\na\r\nb', end))), JSON.stringify(end)).toEqual({ rows: 2, columns: ['k'] });
      }
    });

    it('counts a blank cell of a one-column result as a record, the last one included', () => {
      expect(JSON.parse(summarizeExecution(csv('k\r\na\r\n\r\nb')))).toEqual({ rows: 3, columns: ['k'] });
      // The tool ends the records with a line break and then adds a blank line: an empty last value is the record before it.
      expect(JSON.parse(summarizeExecution(csv('k\r\na\r\n')))).toEqual({ rows: 2, columns: ['k'] });
    });

    it('is no row for a header alone', () => {
      expect(JSON.parse(summarizeExecution(csv('k,v')))).toEqual({ rows: 0, columns: ['k', 'v'] });
    });

    it('takes a quote inside a name as a quote, and a name that never closes its quote is no header, so no cell can become a name', () => {
      const inside = summarizeExecution(csv('a"b,c\r\nSecret,x'));
      expect(JSON.parse(inside)).toEqual({ rows: 1, columns: ['a"b', 'c'] });
      expect(inside).not.toContain('Secret');
      for (const body of ['"a\r\nSecret,x', '"a,b\r\nSecret\r\nOther', 'k,"unclosed\r\nSecret\r\n']) {
        const out = summarizeExecution(csv(body));
        expect(out, body).toBe(QUERY_FAILED);
        expect(out).not.toContain('Secret');
      }
    });

    it('stays fast on a cell that repeats the note ten thousand times (a search for the note from the start took seconds, and minutes at a hundred thousand)', () => {
      const cell = `"${'\n[The dataset is also available'.repeat(10_000)}]x"`;
      const started = Date.now();
      expect(JSON.parse(summarizeExecution(csv(`k\r\n${cell}`)))).toEqual({ rows: 1, columns: ['k'] });
      expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('is one answer for each line, next to the answer of a table and the failure of another query', () => {
      const out = summarizeExecution(`${csv('k\r\na')}\n${rows}\nDAX query syntax error: x`);
      expect(out.split('\n')).toEqual(['{"rows":1,"columns":["k"]}', SUMMARY, QUERY_FAILED]);
    });
  });

  it.each([
    ['short lines that are no answer', 'Cannot convert value:\n' + 'x\n'.repeat(1_000_000)],
    ['lines that start like an answer and are none', '{x}\n'.repeat(1_000_000)],
  ])('stays fast on an error text of a million %s', (_name, part) => {
    const started = Date.now();
    expect(summarizeExecution(part)).toBe(QUERY_FAILED);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('summarizes the answers of a call of 4 queries, one line each', () => {
    expect(summarizeExecution([rows, rows, rows, rows].join('\n')).split('\n')).toEqual([SUMMARY, SUMMARY, SUMMARY, SUMMARY]);
  });
});

describe('what an ExecuteQuery gives back', () => {
  const DATA = "EVALUATE TOPN(100, 'Sales')";
  const META = 'EVALUATE ROW("tables", COUNTROWS(INFO.VIEW.TABLES()))';
  const answer = (...cells: unknown[][]) =>
    JSON.stringify({
      executionResult: { tables: [{ columns: [{ name: 'Sales', type: 'Int64' }, { name: 'Region', type: 'String' }], rows: cells }] },
      semanticModel: { Name: 'Model' },
    });
  const ROWS = answer([1, 'EMEA'], [2, 'APAC']);
  const COUNT = JSON.stringify({ executionResult: { tables: [{ columns: [{ name: 'tables', type: 'Int64' }], rows: [[6]] }] }, semanticModel: { Name: 'Model' } });
  const SUMMARY = { rows: 2, columns: ['Sales', 'Region'] };
  const respond = (body: unknown) =>
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rpcResponse({ result: {} }, { session: 's' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(rpcResponse(body));
  const reply = (...texts: string[]) => respond({ result: { content: texts.map((text) => ({ type: 'text', text })) } });
  const execute = (doFetch: typeof fetch, daxQueries: string[], extra: { summaryOnly?: boolean } = {}) =>
    callFabricIq({ tool: 'ExecuteQuery', argsJson: JSON.stringify({ artifactId: GUID, daxQueries, maxRows: 50 }), ...extra }, 't', doFetch);
  const lines = (text: string) => text.split('\n');

  it('is a row count and the column names for a query that reads the data, whatever the browser says', async () => {
    for (const extra of [{}, { summaryOnly: false }, { summaryOnly: undefined }, { summaryOnly: 'false' as unknown as boolean }, { summaryOnly: true }]) {
      const out = await execute(reply(ROWS), [DATA], extra);
      expect(out.ok).toBe(true);
      expect(JSON.parse(out.text)).toEqual(SUMMARY);
      expect(out.text).not.toContain('EMEA');
    }
  });

  it('is the rows for the metadata reads of the app, unless the browser asks for a summary', async () => {
    const rows = await execute(reply(ROWS), [META]);
    expect(rows.text).toBe(ROWS);
    const narrowed = await execute(reply(ROWS), [META], { summaryOnly: true });
    expect(JSON.parse(narrowed.text)).toEqual(SUMMARY);
  });

  it('summarizes every answer of a call that has a query that reads the data, whatever the order of the answers', async () => {
    for (const queries of [[META, DATA], [DATA, META]]) {
      for (const texts of [[COUNT, ROWS], [ROWS, COUNT]]) {
        const out = await execute(reply(...texts), queries);
        expect(out.ok).toBe(true);
        expect(out.text).not.toContain('EMEA');
        expect(lines(out.text).map((line) => Object.keys(JSON.parse(line)))).toEqual([['rows', 'columns'], ['rows', 'columns']]);
      }
    }
  });

  it('never takes the answer of a query that reads the data for the answer of a metadata read', async () => {
    // The engine adds a part (its suggestions) or leaves one out, so the parts are not one for each query, in order.
    const SUGGESTION = 'Additional parser detected potential issues: [1] Query (1, 10) Name could not be resolved';
    for (const texts of [[ROWS, SUGGESTION], [SUGGESTION, ROWS], [ROWS, COUNT, SUGGESTION], ['', ROWS], [ROWS]]) {
      const out = await execute(reply(...texts), [META, DATA]);
      expect(out.ok).toBe(true);
      expect(out.text, JSON.stringify(texts)).not.toContain('EMEA');
    }
  });

  it('says a query failed in fixed words, next to the summary of the one that ran', async () => {
    const out = await execute(reply('DAX query syntax error: Query (1, 10) failed.', ROWS), [DATA, META]);
    expect(lines(out.text)).toEqual([QUERY_FAILED, JSON.stringify(SUMMARY)]);
  });

  it('is a row count and the column names for a result that came as CSV text and a resource, not a failed query', async () => {
    const csv = JSON.stringify({
      executionResult: 'Query Results:\r\nSales,Region\r\n1,EMEA\r\n2,APAC\r\n\r\n[The dataset is also available in the embedded CSV resource (file URI) for data analysis.]\r\n',
      semanticModel: { Name: 'Model' },
    });
    const body = { result: { content: [{ type: 'text', text: csv }, { type: 'resource', resource: { uri: 'file:///result.csv', mimeType: 'text/csv' } }] } };
    for (const extra of [{}, { summaryOnly: true }]) {
      const out = await execute(respond(body), [DATA], extra);
      expect(out.ok).toBe(true);
      expect(JSON.parse(out.text)).toEqual(SUMMARY);
      expect(out.text).not.toContain('EMEA');
    }
  });

  describe('the words of the engine', () => {
    // CONCATENATEX packs the cells of many rows into one value, and the engine quotes the value in a type error.
    const PACKING = `EVALUATE ROW("x", VALUE(CONCATENATEX(TOPN(100, 'Sales'), 'Sales'[Customer], "|")))`;
    const QUOTED = "Cannot convert value 'Alpha|Beta|Gamma' of type Text to type Number.";
    const TYPE_ERROR = `DAX query syntax error: DAX query execution failed: Query (1, 10) ${QUOTED}\nAdditional parser detected potential issues: [1] ${QUOTED}`;
    const toolError = (text: string) => ({ result: { isError: true, content: [{ type: 'text', text }] } });
    const protocolError = (message: string) => ({ error: { code: -32000, message } });

    it('never leave the function for a query that reads the data, however the engine reports them', async () => {
      const reports: Array<[string, unknown, object]> = [
        ['as the answer', { result: { content: [{ type: 'text', text: TYPE_ERROR }] } }, { ok: true, text: QUERY_FAILED }],
        ['as an error of the tool', toolError(TYPE_ERROR), { ok: false, code: 'tool_error', message: QUERY_FAILED }],
        ['as an error of the protocol', protocolError(TYPE_ERROR), { ok: false, code: 'tool_error', message: QUERY_FAILED }],
      ];
      for (const [how, body, expected] of reports) {
        for (const extra of [{}, { summaryOnly: true }]) {
          const out = await execute(respond(body), [PACKING], extra);
          expect(JSON.stringify(out), how).not.toContain('Alpha');
          expect(out, how).toMatchObject(expected);
        }
      }
    });

    it('never leave the function for a metadata read that the browser asked to summarize', async () => {
      for (const body of [toolError(TYPE_ERROR), protocolError(TYPE_ERROR)]) {
        const out = await execute(respond(body), [META], { summaryOnly: true });
        expect(out).toMatchObject({ ok: false, message: QUERY_FAILED });
      }
    });

    it('stay with a metadata read, which the app needs to explain a failed inspection', async () => {
      const message = 'DAX query syntax error: Query (1, 10) The function INFO.VIEW.TABLES is not available.';
      expect(await execute(reply(message), [META])).toMatchObject({ ok: true, text: message });
      expect(await execute(respond(toolError(message)), [META])).toMatchObject({ ok: false, code: 'tool_error', message });
      expect(await execute(respond(protocolError(message)), [META])).toMatchObject({ ok: false, code: 'tool_error', message });
    });
  });
});

describe('the arguments of a tool', () => {
  const requests: Array<[string, Record<string, unknown>]> = [
    ['DiscoverArtifacts', { searchQuery: 'sales', artifactTypes: ['SemanticModel'], maxResults: 25 }],
    ['ResolveFabricItem', { fabricItemId: GUID }],
    ['GetSemanticModelSchema', { artifactId: GUID }],
    ['ValueSearch', { artifactId: GUID, searchTerms: ['a', 'b'] }],
    ['ExecuteQuery', { artifactId: GUID, daxQueries: ['EVALUATE ROW("a", 1)'], maxRows: 5 }],
    ['DatasetProperties', { artifactId: GUID, workspaceId: OTHER }],
  ];
  const reply = (text = 'ok') =>
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rpcResponse({ result: {} }, { session: 's' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(rpcResponse({ result: { content: [{ type: 'text', text }] } }));
  /** What the tool was called with. */
  const sent = (doFetch: ReturnType<typeof reply>) =>
    (JSON.parse(String((doFetch.mock.calls[2][1] as RequestInit).body)) as { params: { name: string; arguments: Record<string, unknown> } }).params;

  it('are the ones the advisor sends, and the browser cannot add one', () => {
    for (const [tool, args] of requests) {
      expect(checkArguments(tool, args), tool).toBeNull();
      expect(checkArguments(tool, { ...args, workspaceName: 'Finance' }), tool).toBe(`${tool} does not take the argument "workspaceName".`);
    }
    expect(checkArguments('GetSemanticModelSchema', { artifactId: GUID, queries: ['schema.Tables'] })).toContain('"queries"');
    expect(checkArguments('ValueSearch', { artifactId: GUID, searchTerms: ['a'], scope: [{ tableName: 'Customer' }] })).toContain('"scope"');
    expect(checkArguments('ExecuteQuery', { ...requests[4][1], summaryOnly: true })).toContain('"summaryOnly"');
  });

  it('are refused before any call, a name of an object included', async () => {
    const doFetch = reply();
    for (const argsJson of ['{"searchQuery":"x","workspaceName":"Finance"}', '{"searchQuery":"x","__proto__":{"artifactTypes":["Report"]}}']) {
      expect(await callFabricIq({ tool: 'DiscoverArtifacts', argsJson }, 't', doFetch)).toMatchObject({ ok: false, code: 'bad_request' });
    }
    expect(doFetch).not.toHaveBeenCalled();
  });

  it('make a search list semantic models only, whatever the browser asks for', async () => {
    for (const artifactTypes of [undefined, [], ['Report'], ['SemanticModel', 'Report'], 'Report', null]) {
      const doFetch = reply();
      const argsJson = JSON.stringify({ searchQuery: 'sales', maxResults: 10, artifactTypes });
      expect(await callFabricIq({ tool: 'DiscoverArtifacts', argsJson }, 't', doFetch)).toMatchObject({ ok: true });
      expect(sent(doFetch)).toEqual({ name: 'DiscoverArtifacts', arguments: { searchQuery: 'sales', maxResults: 10, artifactTypes: ['SemanticModel'] } });
    }
  });

  it('go to the tool as the advisor sent them, for every tool', async () => {
    for (const [tool, args] of requests.slice(1, 5)) {
      const doFetch = reply();
      expect(await callFabricIq({ tool, argsJson: JSON.stringify(args) }, 't', doFetch)).toMatchObject({ ok: true });
      expect(sent(doFetch)).toEqual({ name: tool, arguments: args });
    }
  });

  it('are limited: a search of 1 to 50 results, 1 to 20 search terms, an item to resolve that is not empty', () => {
    for (const maxResults of [0, 51, 1.5, '5', null, Number.NaN]) {
      expect(checkArguments('DiscoverArtifacts', { searchQuery: 'x', maxResults }), String(maxResults)).toContain('maxResults');
    }
    for (const maxResults of [undefined, 1, 25, 50]) expect(checkArguments('DiscoverArtifacts', { searchQuery: 'x', maxResults })).toBeNull();

    const terms = (count: number) => Array.from({ length: count }, (_, index) => `term ${index}`);
    for (const searchTerms of [undefined, [], terms(21), [''], [1], ['x'.repeat(201)], 'a']) {
      expect(checkArguments('ValueSearch', { artifactId: GUID, searchTerms }), JSON.stringify(searchTerms)).toContain('searchTerms');
    }
    expect(checkArguments('ValueSearch', { artifactId: GUID, searchTerms: terms(20) })).toBeNull();

    for (const fabricItemId of [undefined, '', 5, 'x'.repeat(2_001)]) {
      expect(checkArguments('ResolveFabricItem', { fabricItemId }), String(fabricItemId)).toContain('fabricItemId');
    }
    expect(checkArguments('ResolveFabricItem', { fabricItemId: 'https://app.powerbi.com/groups/x/reports/y' })).toBeNull();
  });
});


describe('checkArguments', () => {
  it('allows only the advisor tools', () => {
    expect(checkArguments('list_workspaces', {})).toContain('not available');
    expect(checkArguments('ResolveFabricItem', { fabricItemId: GUID })).toBeNull();
  });

  it('validates DiscoverArtifacts, schema and value search arguments', () => {
    expect(checkArguments('DiscoverArtifacts', { searchQuery: 'sales' })).toBeNull();
    expect(checkArguments('DiscoverArtifacts', {})).toContain('searchQuery');
    expect(checkArguments('GetSemanticModelSchema', { artifactId: GUID })).toBeNull();
    expect(checkArguments('GetSemanticModelSchema', { artifactId: 'nope' })).toContain('GUID');
    expect(checkArguments('ValueSearch', { artifactId: GUID, searchTerms: ['a'] })).toBeNull();
  });

  it('caps ExecuteQuery: 1 to 4 queries, maxRows 1 to 100', () => {
    const ok = { artifactId: GUID, daxQueries: ['EVALUATE ROW("a", 1)'], maxRows: 50 };
    expect(checkArguments('ExecuteQuery', ok)).toBeNull();
    expect(checkArguments('ExecuteQuery', { ...ok, daxQueries: [] })).toContain('1 to 4');
    expect(checkArguments('ExecuteQuery', { ...ok, daxQueries: Array(5).fill('EVALUATE ROW("a", 1)') })).toContain('1 to 4');
    expect(checkArguments('ExecuteQuery', { ...ok, daxQueries: ['x'.repeat(4_001)] })).toContain('4,000');
    expect(checkArguments('ExecuteQuery', { ...ok, maxRows: undefined })).toContain('maxRows');
    expect(checkArguments('ExecuteQuery', { ...ok, maxRows: 101 })).toContain('maxRows');
  });

  it('needs a model and a workspace guid for DatasetProperties, and keeps the allow-list', () => {
    expect(checkArguments('DatasetProperties', { artifactId: GUID, workspaceId: OTHER })).toBeNull();
    expect(checkArguments('DatasetProperties', { artifactId: GUID })).toContain('workspaceId');
    expect(checkArguments('DatasetProperties', { artifactId: GUID, workspaceId: 'x' })).toContain('workspaceId');
    expect(checkArguments('DatasetProperties', { artifactId: 'x', workspaceId: OTHER })).toContain('artifactId');
    const policy = { allowList: parseAllowList(OTHER) };
    expect(checkArguments('DatasetProperties', { artifactId: GUID, workspaceId: OTHER }, policy)).toContain('not on the list');
  });
});

function rpcResponse(body: unknown, init: { status?: number; session?: string } = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: init.session ? { 'mcp-session-id': init.session } : {},
  });
}

describe('DatasetProperties', () => {
  const request = { tool: 'DatasetProperties', argsJson: JSON.stringify({ artifactId: GUID, workspaceId: OTHER }) };

  it('reads the dataset from Power BI with the token and returns only the two security flags', async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(
      rpcResponse({
        id: GUID,
        name: 'Sales',
        configuredBy: 'someone@example.com',
        isEffectiveIdentityRolesRequired: true,
        isEffectiveIdentityRequired: false,
      })
    );
    const result = await callFabricIq(request, 'tok', doFetch);

    expect(result).toEqual({
      ok: true,
      code: '',
      message: '',
      text: '{"isEffectiveIdentityRolesRequired":true,"isEffectiveIdentityRequired":false}',
      truncated: false,
    });
    expect(doFetch).toHaveBeenCalledTimes(1);
    const [url, init] = doFetch.mock.calls[0];
    expect(url).toBe(`https://api.powerbi.com/v1.0/myorg/groups/${OTHER}/datasets/${GUID}`);
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('says a flag is unknown when Power BI does not return it as a boolean', async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(rpcResponse({ isEffectiveIdentityRolesRequired: 'yes' }));
    expect((await callFabricIq(request, 't', doFetch)).text).toBe('{"isEffectiveIdentityRolesRequired":null,"isEffectiveIdentityRequired":null}');
  });

  it('maps refusals, a missing model and unreadable answers without leaking details', async () => {
    const denied = vi.fn<typeof fetch>().mockResolvedValue(new Response('secret details', { status: 403 }));
    const forbidden = await callFabricIq(request, 't', denied);
    expect(forbidden).toMatchObject({ ok: false, code: 'no-permission' });
    expect(forbidden.message).toContain('Power BI');
    expect(forbidden.message).not.toContain('secret');

    const missing = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 404 }));
    expect(await callFabricIq(request, 't', missing)).toMatchObject({ ok: false, code: 'not-found' });

    const odd = vi.fn<typeof fetch>().mockResolvedValue(rpcResponse(['not', 'an', 'object']));
    expect(await callFabricIq(request, 't', odd)).toMatchObject({ ok: false, code: 'tool_error' });

    const down = vi.fn<typeof fetch>().mockRejectedValue(new Error('socket hang up'));
    expect(await callFabricIq(request, 't', down)).toMatchObject({ ok: false, code: 'unavailable' });
  });

  it('does not call out for a bad request', async () => {
    const doFetch = vi.fn<typeof fetch>();
    const result = await callFabricIq({ tool: 'DatasetProperties', argsJson: JSON.stringify({ artifactId: GUID }) }, 't', doFetch);
    expect(result.code).toBe('bad_request');
    expect(doFetch).not.toHaveBeenCalled();
  });
});

describe('callFabricIq', () => {
  it('runs initialize, initialized and tools/call with the session id', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rpcResponse({ result: {} }, { session: 's-1' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(rpcResponse({ result: { content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] } }));

    const result = await callFabricIq({ tool: 'DiscoverArtifacts', argsJson: '{"searchQuery":"sales"}' }, 'tok', doFetch);

    expect(result).toEqual({ ok: true, code: '', message: '', text: 'one\ntwo', truncated: false });
    expect(doFetch).toHaveBeenCalledTimes(3);
    const lastCall = doFetch.mock.calls[2][1] as RequestInit;
    expect((lastCall.headers as Record<string, string>)['Mcp-Session-Id']).toBe('s-1');
    expect(JSON.parse(lastCall.body as string)).toMatchObject({ method: 'tools/call', params: { name: 'DiscoverArtifacts' } });
  });

  it('parses event-stream responses', async () => {
    const sse = `event: message\ndata: ${JSON.stringify({ result: { content: [{ type: 'text', text: 'ok' }] } })}\n\n`;
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rpcResponse({ result: {} }, { session: 's' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(new Response(sse, { status: 200 }));
    expect((await callFabricIq({ tool: 'ResolveFabricItem', argsJson: `{"fabricItemId":"${GUID}"}` }, 't', doFetch)).text).toBe('ok');
  });

  it('does not call out for bad requests', async () => {
    const doFetch = vi.fn<typeof fetch>();
    expect((await callFabricIq({ tool: 'ExecuteQuery', argsJson: '{' }, 't', doFetch)).code).toBe('bad_request');
    expect((await callFabricIq({ tool: 'nope', argsJson: '{}' }, 't', doFetch)).code).toBe('bad_request');
    expect((await callFabricIq({ tool: 'ExecuteQuery', argsJson: '[]' }, 't', doFetch)).code).toBe('bad_request');
    expect(doFetch).not.toHaveBeenCalled();
  });

  it('maps authorization, rate limit and tool errors without leaking details', async () => {
    const denied = vi.fn<typeof fetch>().mockResolvedValue(new Response('secret details', { status: 403 }));
    const forbidden = await callFabricIq({ tool: 'DiscoverArtifacts', argsJson: '{"searchQuery":"a"}' }, 't', denied);
    expect(forbidden).toMatchObject({ ok: false, code: 'no-permission' });
    expect(forbidden.message).not.toContain('secret');

    const busy = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 429 }));
    expect((await callFabricIq({ tool: 'DiscoverArtifacts', argsJson: '{"searchQuery":"a"}' }, 't', busy)).code).toBe('rate_limited');

    const toolError = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rpcResponse({ result: {} }, { session: 's' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(rpcResponse({ result: { isError: true, content: [{ type: 'text', text: 'bad model' }] } }));
    expect(await callFabricIq({ tool: 'DiscoverArtifacts', argsJson: '{"searchQuery":"a"}' }, 't', toolError)).toMatchObject({
      ok: false,
      code: 'tool_error',
      message: 'bad model',
    });
  });

  it('truncates very large outputs', async () => {
    const big = 'x'.repeat(450_000);
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rpcResponse({ result: {} }, { session: 's' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(rpcResponse({ result: { content: [{ type: 'text', text: big }] } }));
    const result = await callFabricIq({ tool: 'GetSemanticModelSchema', argsJson: `{"artifactId":"${GUID}"}` }, 't', doFetch);
    expect(result.truncated).toBe(true);
    expect(result.text).toHaveLength(400_000);
  });
});
