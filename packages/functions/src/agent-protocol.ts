import type {
  AgentEvent,
  AgentInputItem,
  AgentTurnResult,
  AgentTurnStatus,
} from './agent-types.js';

import { LIMITS } from './agent-config.js';

/** A problem with what the browser sent. The message is safe to show to the user. */
export class RequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0) throw new RequestError(`${field} is required.`);
  if (value.length > max) throw new RequestError(`${field} is longer than ${max} characters.`);
  return value;
}

/** Turns the browser's flat items into Responses API input items. Rejects anything unexpected. */
export function buildInput(items: unknown): unknown[] {
  if (!Array.isArray(items) || items.length === 0) throw new RequestError('Send at least one item.');
  if (items.length > LIMITS.maxItems) throw new RequestError(`Send at most ${LIMITS.maxItems} items.`);

  return items.map((raw: unknown, index) => {
    if (!isRecord(raw)) throw new RequestError(`Item ${index + 1} is not an object.`);
    const item = raw as Partial<AgentInputItem>;
    switch (item.kind) {
      case 'message':
        return {
          type: 'message',
          role: 'user',
          content: requireText(item.text, 'text', LIMITS.maxTextChars),
        };
      case 'function_output':
        return {
          type: 'function_call_output',
          call_id: requireText(item.callId, 'callId', 200),
          output: requireText(item.output, 'output', LIMITS.maxOutputChars),
        };
      case 'approval': {
        if (typeof item.approve !== 'boolean') throw new RequestError('approve must be true or false.');
        const reason =
          typeof item.reason === 'string' && item.reason.length > 0 ? item.reason.slice(0, 400) : undefined;
        return {
          type: 'mcp_approval_response',
          approval_request_id: requireText(item.approvalRequestId, 'approvalRequestId', 200),
          approve: item.approve,
          ...(reason ? { reason } : {}),
        };
      }
      default:
        throw new RequestError(`Item ${index + 1} has an unknown kind.`);
    }
  });
}

function clip(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function messageText(item: Record<string, unknown>): string {
  const content = Array.isArray(item.content) ? item.content : [];
  return content
    .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
    .join('');
}

function toStatus(value: unknown): AgentTurnStatus {
  if (value === 'completed') return 'completed';
  if (value === 'failed') return 'failed';
  return 'incomplete';
}

/** Maps a Responses API response to the compact events the browser needs. */
export function parseResponse(conversationId: string, response: unknown): AgentTurnResult {
  const body = isRecord(response) ? response : {};
  const events: AgentEvent[] = [];

  // The harness runs some function tools itself (for example `skill`) and returns the output in the same response.
  const output = Array.isArray(body.output) ? body.output : [];
  const resolvedCalls = new Set<string>();
  for (const raw of output) {
    if (isRecord(raw) && raw.type === 'function_call_output' && typeof raw.call_id === 'string') {
      resolvedCalls.add(raw.call_id);
    }
  }

  for (const raw of output) {
    if (!isRecord(raw)) continue;
    switch (raw.type) {
      case 'message': {
        const text = messageText(raw);
        if (text.length > 0) events.push({ kind: 'assistant', text: clip(text, LIMITS.maxAssistantChars) });
        break;
      }
      case 'mcp_call': {
        const failed = raw.error !== undefined && raw.error !== null;
        events.push({
          kind: 'mcp_call',
          serverLabel: typeof raw.server_label === 'string' ? raw.server_label : undefined,
          name: typeof raw.name === 'string' ? raw.name : undefined,
          argsJson: clip(raw.arguments, 2_000),
          text: clip(failed ? raw.error : raw.output, LIMITS.maxResultPreviewChars),
          failed,
        });
        break;
      }
      case 'function_call':
        if (typeof raw.call_id === 'string' && resolvedCalls.has(raw.call_id)) {
          // Already answered by the harness: report it as activity, never as work for the browser.
          events.push({
            kind: 'mcp_call',
            serverLabel: 'harness',
            name: typeof raw.name === 'string' ? raw.name : undefined,
            argsJson: clip(raw.arguments, 500),
          });
          break;
        }
        events.push({
          kind: 'function_call',
          id: typeof raw.call_id === 'string' ? raw.call_id : undefined,
          name: typeof raw.name === 'string' ? raw.name : undefined,
          argsJson: clip(raw.arguments, LIMITS.maxArgsChars),
        });
        break;
      case 'mcp_approval_request':
        events.push({
          kind: 'approval_request',
          id: typeof raw.id === 'string' ? raw.id : undefined,
          serverLabel: typeof raw.server_label === 'string' ? raw.server_label : undefined,
          name: typeof raw.name === 'string' ? raw.name : undefined,
          argsJson: clip(raw.arguments, LIMITS.maxArgsChars),
        });
        break;
      default:
        break;
    }
  }

  const usage = isRecord(body.usage) ? body.usage : {};
  const error = isRecord(body.error) ? body.error : null;
  const result: AgentTurnResult = {
    conversationId,
    responseId: typeof body.id === 'string' ? body.id : '',
    status: error ? 'failed' : toStatus(body.status),
    events,
    inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
    outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
  };
  if (error) {
    result.errorCode = typeof error.code === 'string' ? error.code : 'agent_error';
    result.errorMessage = clip(typeof error.message === 'string' ? error.message : 'The agent reported an error.', 500);
  }
  return result;
}

/** Friendly, non-leaky description of an upstream HTTP failure. */
export function describeUpstreamFailure(status: number): { code: string; message: string } {
  switch (status) {
    case 401:
      return { code: 'unauthorized', message: 'The advisor rejected the app’s sign-in. Redeploy the app or sign in again.' };
    case 403:
      return {
        code: 'forbidden',
        message:
          'The app’s identity has no access to the Foundry project. Give the app owner the Azure AI User role on the project.',
      };
    case 404:
      return { code: 'not_found', message: 'The advisor agent or conversation was not found. Start a new conversation.' };
    case 429:
      return { code: 'rate_limited', message: 'The model is busy. Wait a few seconds and try again.' };
    case 400:
    case 422:
      return { code: 'bad_request', message: 'The advisor could not process that request. Start a new conversation.' };
    default:
      return { code: 'upstream_error', message: `The advisor service returned an error (${status}). Try again.` };
  }
}

export function failedResult(
  conversationId: string,
  code: string,
  message: string
): AgentTurnResult {
  return {
    conversationId,
    responseId: '',
    status: 'failed',
    events: [],
    inputTokens: 0,
    outputTokens: 0,
    errorCode: code,
    errorMessage: message,
  };
}
