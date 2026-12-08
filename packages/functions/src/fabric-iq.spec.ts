import { describe, expect, it, vi } from 'vitest';

import { callFabricIq, checkArguments, filterDiscovered, parseAllowList, summarizeExecution } from './fabric-iq.js';

const GUID = 'fab1c00d-0000-4000-8000-00000000000d';
const OTHER = 'fab1c014-0000-4000-8000-000000000014';

describe('allow-list', () => {
  it('parses guids from any separator, in lower case', () => {
    const list = parseAllowList(`${GUID.toUpperCase()}, ${OTHER};nonsense\n`);
    expect([...(list ?? [])].sort()).toEqual([OTHER, GUID].sort());
  });

  it('is no list only when the value is missing, empty or white space', () => {
    for (const value of [undefined, null, '', '   ', '\r\n', '\ufeff', ' \ufeff\t\n']) {
      expect(parseAllowList(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('reads the quotes that cmd.exe stores with `echo "<id>,<id>"`, so no id is lost', () => {
    const third = 'fab1c015-0000-4000-8000-000000000015';
    // Two ids used to leave none (so no list at all), three used to leave only the middle one.
    expect([...(parseAllowList(`"${GUID},${OTHER}" \r\n`) ?? [])].sort()).toEqual([OTHER, GUID].sort());
    expect([...(parseAllowList(`"${GUID},${OTHER},${third}" \r\n`) ?? [])].sort()).toEqual([OTHER, GUID, third].sort());
  });

  it('strips straight and curly quotes, apostrophes, a byte order mark and white space around each id', () => {
    const wrapped = [`\ufeff"${GUID}"`, `‘${OTHER.toUpperCase()}’;`, ` “${GUID}” `, `'${OTHER}'`];
    for (const value of [wrapped.join(','), wrapped.join('\n'), `\ufeff${wrapped.join(' ; ')}\r\n`]) {
      expect([...(parseAllowList(value) ?? [])].sort()).toEqual([OTHER, GUID].sort());
    }
  });

  it('keeps the ids of a list that has a typo in it, and never allows more than it says', () => {
    const typo = `${OTHER.slice(0, -1)}g`;
    expect([...(parseAllowList(`${GUID}, ${typo}`) ?? [])]).toEqual([GUID]);
    expect([...(parseAllowList(`"${GUID}", "${OTHER.slice(1)}"`) ?? [])]).toEqual([GUID]);
  });

  it('is an empty list, which allows no model, when the value holds no id: a typo or a stray word never lifts the limit', () => {
    const typo = `${GUID.slice(0, -1)}g`;
    for (const value of ['not a guid', 'nonsense', '""', "''", '[]', '","', typo, GUID.slice(1), `${GUID}0`, `x${GUID}`, GUID.replaceAll('-', '')]) {
      const list = parseAllowList(value);
      expect(list, value).not.toBeNull();
      expect(list?.size, value).toBe(0);
    }
  });

  it('refuses every model, and lists none, when the list is empty', async () => {
    const policy = { allowedArtifactIds: parseAllowList('not a guid') };
    const calls: Array<[string, Record<string, unknown>]> = [
      ['ResolveFabricItem', { fabricItemId: GUID }],
      ['GetSemanticModelSchema', { artifactId: GUID }],
      ['ValueSearch', { artifactId: GUID, searchTerms: ['a'] }],
      ['ExecuteQuery', { artifactId: GUID, daxQueries: ['EVALUATE ROW("a", 1)'], maxRows: 5 }],
      ['DatasetProperties', { artifactId: GUID, workspaceId: OTHER }],
    ];
    for (const [tool, args] of calls) expect(checkArguments(tool, args, policy), tool).toContain('not on the list');

    const answer = JSON.stringify({ artifacts: [{ Name: 'Any', ArtifactId: GUID }], totalResults: 1 });
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rpcResponse({ result: {} }, { session: 's' }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(rpcResponse({ result: { content: [{ type: 'text', text: answer }] } }));
    const found = await callFabricIq({ tool: 'DiscoverArtifacts', argsJson: '{"searchQuery":"x"}' }, 't', doFetch, policy);
    expect(JSON.parse(found.text)).toMatchObject({ totalResults: 0, artifacts: [] });
  });

  it('refuses models that are not listed, whatever the letter case', () => {
    const policy = { allowedArtifactIds: parseAllowList(GUID) };
    expect(checkArguments('GetSemanticModelSchema', { artifactId: GUID.toUpperCase() }, policy)).toBeNull();
    expect(checkArguments('GetSemanticModelSchema', { artifactId: OTHER }, policy)).toContain('not on the list');
    expect(checkArguments('ValueSearch', { artifactId: OTHER, searchTerms: ['a'] }, policy)).toContain('not on the list');
    expect(
      checkArguments('ExecuteQuery', { artifactId: OTHER, daxQueries: ['EVALUATE ROW("a", 1)'], maxRows: 5 }, policy)
    ).toContain('not on the list');
  });

  it('needs a guid to resolve an item when a list is set', () => {
    const policy = { allowedArtifactIds: parseAllowList(GUID) };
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
    const policy = { allowedArtifactIds: parseAllowList(GUID) };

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

  it('keeps a short engine error', () => {
    expect(summarizeExecution('DAX query syntax error: ' + 'x'.repeat(500))).toHaveLength(300);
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
    const policy = { allowedArtifactIds: parseAllowList(OTHER) };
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
