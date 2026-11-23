/**
 * The browser's connection to the advisor agent: one `agentTurn` call is one model round.
 * Types come from the generated function schema so a change of the function shows up here.
 */
import type { AppFunctionsSchema } from '@rayfin-app/functions/types';

export type AgentTurnRequest = AppFunctionsSchema['agentTurn']['input']['request'];
export type AgentTurnResult = AppFunctionsSchema['agentTurn']['output'];
export type AgentTurnEvent = AgentTurnResult['events'][number];
export type AgentInputItem = AgentTurnRequest['items'][number];

export interface AgentTransport {
  /** Never rejects: a connection problem comes back as a failed turn with a message for the admin. */
  turn(request: AgentTurnRequest): Promise<AgentTurnResult>;
}

/** A model round can take minutes; the function host stops at about 250 seconds. */
export const TURN_TIMEOUT_MS = 240_000;

export function failedTurn(
  conversationId: string | undefined,
  errorCode: string,
  errorMessage: string
): AgentTurnResult {
  return {
    conversationId: conversationId ?? '',
    responseId: '',
    status: 'failed',
    events: [],
    inputTokens: 0,
    outputTokens: 0,
    errorCode,
    errorMessage,
  };
}

/** A friendly failure for anything the client or the function host threw. Never echoes the error. */
export function describeTransportError(error: unknown): { code: string; message: string } {
  const name = error instanceof Error ? error.name : '';
  const text = error instanceof Error ? error.message : '';
  if (name === 'MissingRayfinConfigError') {
    return { code: 'unavailable', message: 'The advisor is not available in this environment.' };
  }
  if (/timeout|timed out|abort/i.test(`${name} ${text}`)) {
    return { code: 'timeout', message: 'The advisor took too long to answer. Ask a narrower question or try again.' };
  }
  if (name === 'NetworkError' || (error instanceof TypeError && /fetch|network/i.test(text))) {
    return { code: 'network', message: 'The advisor could not be reached. Check your connection and try again.' };
  }
  return { code: 'client_error', message: 'The advisor could not be reached. Try again.' };
}

function isTurnResult(value: unknown): value is AgentTurnResult {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<AgentTurnResult>;
  return Array.isArray(candidate.events) && typeof candidate.status === 'string';
}

export function createRayfinTransport(): AgentTransport {
  return {
    async turn(request) {
      try {
        // Loaded on the first message, so rendering the app never touches the Rayfin client.
        const { getRayfinClient } = await import('@/lib/rayfin-client');
        const client = await getRayfinClient();
        const result: unknown = await client.functions.agentTurn.invoke({ request }, { timeoutMs: TURN_TIMEOUT_MS });
        if (!isTurnResult(result)) {
          return failedTurn(request.conversationId, 'bad_response', 'The advisor sent an answer the app could not read.');
        }
        return result;
      } catch (error) {
        const failure = describeTransportError(error);
        return failedTurn(request.conversationId, failure.code, failure.message);
      }
    },
  };
}
