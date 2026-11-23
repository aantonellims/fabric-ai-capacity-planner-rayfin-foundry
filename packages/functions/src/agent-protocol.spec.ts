import { describe, expect, it } from 'vitest';

import { RequestError, buildInput, describeUpstreamFailure, parseResponse } from './agent-protocol.js';

describe('buildInput', () => {
  it('maps the three item kinds to Responses API items', () => {
    const input = buildInput([
      { kind: 'message', text: 'hello' },
      { kind: 'function_output', callId: 'call_1', output: '{"ok":true}' },
      { kind: 'approval', approvalRequestId: 'mcpr_1', approve: false, reason: 'no' },
    ]);
    expect(input).toEqual([
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
      { type: 'mcp_approval_response', approval_request_id: 'mcpr_1', approve: false, reason: 'no' },
    ]);
  });

  it.each([
    [undefined, 'at least one'],
    [[], 'at least one'],
    [Array.from({ length: 21 }, () => ({ kind: 'message', text: 'x' })), 'at most 20'],
    [[{ kind: 'message', text: '' }], 'text is required'],
    [[{ kind: 'message', text: 'x'.repeat(8_001) }], 'longer than'],
    [[{ kind: 'function_output', callId: 'c' }], 'output is required'],
    [[{ kind: 'approval', approvalRequestId: 'a' }], 'approve must be'],
    [[{ kind: 'mystery' }], 'unknown kind'],
    [['text'], 'not an object'],
  ])('rejects %j', (items, message) => {
    expect(() => buildInput(items)).toThrow(RequestError);
    expect(() => buildInput(items)).toThrow(message);
  });
});

describe('parseResponse', () => {
  it('turns output items into events and reports usage', () => {
    const result = parseResponse('conv_1', {
      id: 'resp_1',
      status: 'completed',
      usage: { input_tokens: 1200, output_tokens: 34 },
      output: [
        { type: 'reasoning' },
        { type: 'message', content: [{ type: 'output_text', text: 'Hi' }, { type: 'output_text', text: ' there' }] },
        { type: 'function_call', call_id: 'call_9', name: 'get_scenario', arguments: '{}' },
      ],
    });
    expect(result).toMatchObject({
      conversationId: 'conv_1',
      responseId: 'resp_1',
      status: 'completed',
      inputTokens: 1200,
      outputTokens: 34,
    });
    expect(result.events).toEqual([
      { kind: 'assistant', text: 'Hi there' },
      { kind: 'function_call', id: 'call_9', name: 'get_scenario', argsJson: '{}' },
    ]);
  });

  it('never hands the browser a function call the harness already answered', () => {
    const result = parseResponse('conv_1', {
      id: 'resp_2',
      status: 'completed',
      output: [
        { type: 'function_call', call_id: 'call_skill', name: 'skill', arguments: '{"skill":"fabric-ai-cu-forecast"}' },
        { type: 'function_call_output', call_id: 'call_skill', output: 'loaded' },
        { type: 'function_call', call_id: 'call_app', name: 'get_scenario', arguments: '{}' },
      ],
    });
    expect(result.events.filter((e) => e.kind === 'function_call').map((e) => e.id)).toEqual(['call_app']);
    expect(result.events[0]).toMatchObject({ kind: 'mcp_call', serverLabel: 'harness', name: 'skill' });
  });

  it('reports approval requests and mcp calls with clipped previews', () => {
    const result = parseResponse('c', {
      id: 'r',
      status: 'completed',
      output: [
        { type: 'mcp_call', server_label: 's', name: 'tool', arguments: '{}', output: 'y'.repeat(2_000) },
        { type: 'mcp_call', server_label: 's', name: 'bad', arguments: '{}', error: 'boom' },
        { type: 'mcp_approval_request', id: 'mcpr_1', server_label: 's', name: 'ExecuteQuery', arguments: '{"q":1}' },
      ],
    });
    expect(result.events[0].text).toHaveLength(601);
    expect(result.events[1]).toMatchObject({ failed: true, text: 'boom' });
    expect(result.events[2]).toMatchObject({ kind: 'approval_request', id: 'mcpr_1', name: 'ExecuteQuery' });
  });

  it('marks failures and incomplete responses', () => {
    expect(parseResponse('c', { id: 'r', status: 'failed', error: { code: 'x', message: 'bad' } })).toMatchObject({
      status: 'failed',
      errorCode: 'x',
      errorMessage: 'bad',
    });
    expect(parseResponse('c', { id: 'r', status: 'in_progress' }).status).toBe('incomplete');
    expect(parseResponse('c', null).events).toEqual([]);
  });
});

describe('describeUpstreamFailure', () => {
  it('maps statuses to friendly, non-leaky messages', () => {
    expect(describeUpstreamFailure(403).code).toBe('forbidden');
    expect(describeUpstreamFailure(429).code).toBe('rate_limited');
    expect(describeUpstreamFailure(500).message).toContain('500');
  });
});
