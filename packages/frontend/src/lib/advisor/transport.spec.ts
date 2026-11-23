import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, getRayfinClient } = vi.hoisted(() => {
  const invoke = vi.fn();
  return { invoke, getRayfinClient: vi.fn(async () => ({ functions: { agentTurn: { invoke } } })) };
});

vi.mock('@/lib/rayfin-client', () => ({ getRayfinClient }));

import { TURN_TIMEOUT_MS, createRayfinTransport, describeTransportError, failedTurn } from './transport';

const request = { conversationId: 'conv-1', items: [{ kind: 'message' as const, text: 'Hello' }] };

describe('createRayfinTransport', () => {
  beforeEach(() => {
    invoke.mockReset();
    getRayfinClient.mockClear();
  });

  it('does not touch the Rayfin client until a message is sent', () => {
    createRayfinTransport();
    expect(getRayfinClient).not.toHaveBeenCalled();
  });

  it('sends one round to the agentTurn function with a long timeout and returns its answer', async () => {
    const answer = {
      conversationId: 'conv-1',
      responseId: 'r1',
      status: 'completed' as const,
      events: [{ kind: 'assistant' as const, text: 'Hi' }],
      inputTokens: 10,
      outputTokens: 2,
    };
    invoke.mockResolvedValue(answer);

    expect(await createRayfinTransport().turn(request)).toBe(answer);
    expect(invoke).toHaveBeenCalledWith({ request }, { timeoutMs: TURN_TIMEOUT_MS });
    expect(TURN_TIMEOUT_MS).toBe(240_000);
  });

  it('turns a thrown error into a failed turn with a friendly message and never echoes the error', async () => {
    invoke.mockRejectedValue(new TypeError('Failed to fetch https://host/secret?token=abc'));
    const result = await createRayfinTransport().turn(request);
    expect(result).toMatchObject({
      conversationId: 'conv-1',
      status: 'failed',
      events: [],
      errorCode: 'network',
      errorMessage: 'The advisor could not be reached. Check your connection and try again.',
    });
    expect(JSON.stringify(result)).not.toMatch(/secret|token/);
  });

  it('fails the turn when the client cannot be created', async () => {
    getRayfinClient.mockRejectedValueOnce(Object.assign(new Error('Missing required Rayfin configuration: apiUrl'), { name: 'MissingRayfinConfigError' }));
    const result = await createRayfinTransport().turn({ items: request.items });
    expect(result).toMatchObject({ conversationId: '', status: 'failed', errorCode: 'unavailable' });
    expect(result.errorMessage).toBe('The advisor is not available in this environment.');
  });

  it('does not trust an answer that is not a turn result', async () => {
    invoke.mockResolvedValue({ output: 'nope' });
    expect(await createRayfinTransport().turn(request)).toMatchObject({ status: 'failed', errorCode: 'bad_response' });
    invoke.mockResolvedValue(null);
    expect(await createRayfinTransport().turn(request)).toMatchObject({ status: 'failed', errorCode: 'bad_response' });
  });
});

describe('describeTransportError', () => {
  it('recognises timeouts and network problems and falls back to a generic message', () => {
    expect(describeTransportError(Object.assign(new Error('x'), { name: 'TimeoutError' })).code).toBe('timeout');
    expect(describeTransportError(new Error('The request timed out after 240000 ms')).code).toBe('timeout');
    expect(describeTransportError(Object.assign(new Error('x'), { name: 'NetworkError' })).code).toBe('network');
    expect(describeTransportError(new Error('Function failed: 500 internal detail')).message).toBe(
      'The advisor could not be reached. Try again.'
    );
    expect(describeTransportError('string error').code).toBe('client_error');
  });

  it('builds a failed turn', () => {
    expect(failedTurn(undefined, 'x', 'y')).toEqual({
      conversationId: '',
      responseId: '',
      status: 'failed',
      events: [],
      inputTokens: 0,
      outputTokens: 0,
      errorCode: 'x',
      errorMessage: 'y',
    });
  });
});
