import type { AgentTurnRequest, AgentTurnResult } from './agent-types.js';

import { LIMITS, agentBaseUrl, AGENT_API_VERSION, type AgentTarget } from './agent-config.js';
import {
  RequestError,
  buildInput,
  describeUpstreamFailure,
  failedResult,
  parseResponse,
} from './agent-protocol.js';

type Fetch = typeof fetch;

interface UpstreamOk {
  ok: true;
  body: unknown;
}
interface UpstreamFailure {
  ok: false;
  status: number;
}

async function post(
  doFetch: Fetch,
  baseUrl: string,
  path: string,
  body: unknown,
  token: string,
  signal: AbortSignal
): Promise<UpstreamOk | UpstreamFailure> {
  const url = `${baseUrl}/${path}?api-version=${AGENT_API_VERSION}`;
  const init: RequestInit = {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  };

  let response = await doFetch(url, init);
  if (response.status === 429) {
    // Rate limited before any work happened, so one short retry is safe.
    const wait = Math.min(Number(response.headers.get('retry-after')) || 2, 8);
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    response = await doFetch(url, init);
  }
  if (!response.ok) {
    console.error(`agentTurn upstream ${path} -> ${response.status}`);
    return { ok: false, status: response.status };
  }
  return { ok: true, body: await response.json() };
}

/**
 * One model round against the advisor agent: start a conversation when needed, send the items,
 * return what the agent said and asked for. The browser runs the tool loop. `target` is the Foundry
 * project and agent of this deployment (see agent-config.ts).
 */
export async function runAgentTurn(
  request: AgentTurnRequest,
  token: string,
  target: AgentTarget,
  doFetch: Fetch = fetch
): Promise<AgentTurnResult> {
  const started = Date.now();
  const baseUrl = agentBaseUrl(target);
  let conversationId = typeof request?.conversationId === 'string' ? request.conversationId : '';

  try {
    if (conversationId.length > 200) throw new RequestError('conversationId is too long.');
    const input = buildInput(request?.items);

    const signal = AbortSignal.timeout(conversationId ? LIMITS.laterRoundTimeoutMs : LIMITS.firstRoundTimeoutMs);

    if (!conversationId) {
      const created = await post(doFetch, baseUrl, 'conversations', {}, token, signal);
      if (!created.ok) {
        const failure = describeUpstreamFailure(created.status);
        return failedResult('', failure.code, failure.message);
      }
      const id = (created.body as { id?: unknown }).id;
      if (typeof id !== 'string' || id.length === 0) {
        return failedResult('', 'upstream_error', 'The advisor did not return a conversation id.');
      }
      conversationId = id;
    }

    const sent = await post(doFetch, baseUrl, 'responses', { conversation: conversationId, input, store: true }, token, signal);
    if (!sent.ok) {
      const failure = describeUpstreamFailure(sent.status);
      return failedResult(conversationId, failure.code, failure.message);
    }

    const result = parseResponse(conversationId, sent.body);
    console.log(
      JSON.stringify({
        evt: 'agentTurn',
        conversation: conversationId,
        items: input.length,
        status: result.status,
        events: result.events.length,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        ms: Date.now() - started,
      })
    );
    return result;
  } catch (error) {
    if (error instanceof RequestError) {
      return failedResult(conversationId, 'bad_request', error.message);
    }
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return failedResult(
        conversationId,
        'timeout',
        'The advisor took too long. Ask a narrower question or try again.'
      );
    }
    console.error('agentTurn failed', error instanceof Error ? error.name : 'unknown');
    return failedResult(conversationId, 'upstream_error', 'The advisor could not be reached. Try again.');
  }
}
