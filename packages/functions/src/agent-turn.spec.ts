import { describe, expect, it, vi } from 'vitest';

import { runAgentTurn } from './agent-turn.js';
import { LIMITS } from './agent-config.js';

const TARGET = { projectEndpoint: 'https://acct.services.ai.azure.com/api/projects/proj', agentName: 'cu-planner-advisor' };

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

const completed = { id: 'resp_1', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ready' }] }], usage: { input_tokens: 10, output_tokens: 2 } };

describe('runAgentTurn', () => {
  it('starts a conversation, then sends one response request', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ id: 'conv_7' }))
      .mockResolvedValueOnce(json(completed));

    const result = await runAgentTurn({ items: [{ kind: 'message', text: 'hi' }] }, 'token', TARGET, doFetch);

    expect(result).toMatchObject({ conversationId: 'conv_7', status: 'completed', events: [{ kind: 'assistant', text: 'ready' }] });
    expect(String(doFetch.mock.calls[0][0])).toBe('https://acct.services.ai.azure.com/api/projects/proj/agents/cu-planner-advisor/endpoint/protocols/openai/conversations?api-version=v1');
    expect(String(doFetch.mock.calls[1][0])).toContain('/responses?api-version=v1');
    const sent = JSON.parse((doFetch.mock.calls[1][1] as RequestInit).body as string);
    expect(sent).toEqual({
      conversation: 'conv_7',
      store: true,
      input: [{ type: 'message', role: 'user', content: 'hi' }],
    });
    expect(((doFetch.mock.calls[1][1] as RequestInit).headers as Record<string, string>).Authorization).toBe('Bearer token');
  });

  it('reuses an existing conversation', async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(json(completed));
    const result = await runAgentTurn({ conversationId: 'conv_1', items: [{ kind: 'message', text: 'again' }] }, 't', TARGET, doFetch);
    expect(result.conversationId).toBe('conv_1');
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('returns structured failures instead of throwing', async () => {
    const noAccess = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 403 }));
    expect(await runAgentTurn({ items: [{ kind: 'message', text: 'hi' }] }, 't', TARGET, noAccess)).toMatchObject({
      status: 'failed',
      errorCode: 'forbidden',
    });

    const bad = vi.fn<typeof fetch>();
    expect(await runAgentTurn({ items: [] }, 't', TARGET, bad)).toMatchObject({ status: 'failed', errorCode: 'bad_request' });
    expect(bad).not.toHaveBeenCalled();

    const broken = vi.fn<typeof fetch>().mockRejectedValue(new Error('network'));
    expect(await runAgentTurn({ items: [{ kind: 'message', text: 'hi' }] }, 't', TARGET, broken)).toMatchObject({
      status: 'failed',
      errorCode: 'upstream_error',
    });
  });

  it('reports a timeout', async () => {
    const slow = vi.fn<typeof fetch>().mockRejectedValue(Object.assign(new Error('t'), { name: 'TimeoutError' }));
    expect(await runAgentTurn({ items: [{ kind: 'message', text: 'hi' }] }, 't', TARGET, slow)).toMatchObject({ errorCode: 'timeout' });
  });

  it('cuts a silent first round sooner than a later one, so a stalled conversation restarts quickly', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const doFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(json({ id: 'conv_3' }))
        .mockResolvedValueOnce(json(completed))
        .mockResolvedValueOnce(json(completed));
      await runAgentTurn({ items: [{ kind: 'message', text: 'hi' }] }, 't', TARGET, doFetch);
      await runAgentTurn({ conversationId: 'conv_3', items: [{ kind: 'message', text: 'again' }] }, 't', TARGET, doFetch);
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([LIMITS.firstRoundTimeoutMs, LIMITS.laterRoundTimeoutMs]);
      expect(LIMITS.firstRoundTimeoutMs).toBeLessThan(LIMITS.laterRoundTimeoutMs);
      expect(LIMITS.laterRoundTimeoutMs).toBeLessThan(250_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it('retries once when rate limited', async () => {
    vi.useFakeTimers();
    try {
      const doFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(json({ id: 'conv_2' }))
        .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'retry-after': '1' } }))
        .mockResolvedValueOnce(json(completed));
      const pending = runAgentTurn({ items: [{ kind: 'message', text: 'hi' }] }, 't', TARGET, doFetch);
      await vi.advanceTimersByTimeAsync(1_500);
      expect((await pending).status).toBe('completed');
      expect(doFetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
