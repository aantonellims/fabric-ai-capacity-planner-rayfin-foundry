// Runs a conversation against the deployed cu-planner-advisor agent the way the app does:
// one Responses API call per model round, executing the agent's function calls with a mock app.
// Uses your az login (audience https://ai.azure.com). Returns a structured transcript.
import { execFileSync } from 'node:child_process';
import { agentBase } from './agent-base.mjs';

export const AGENT_BASE = agentBase();

let cachedToken = { value: '', at: 0 };
function token() {
  // az tokens live about an hour; refresh every 30 minutes.
  if (!cachedToken.value || Date.now() - cachedToken.at > 30 * 60_000) {
    cachedToken = {
      value: execFileSync('az', ['account', 'get-access-token', '--resource', 'https://ai.azure.com', '--query', 'accessToken', '-o', 'tsv'], {
        encoding: 'utf8',
        shell: process.platform === 'win32',
      }).trim(),
      at: Date.now(),
    };
  }
  return cachedToken.value;
}

async function post(path, body, timeoutMs) {
  const res = await fetch(`${AGENT_BASE}/${path}?api-version=v1`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const messageText = (item) => (item.content ?? []).map((c) => c.text ?? '').join('');

/**
 * @param {{ questions: string[], app: ReturnType<import('./mock-app.mjs').createMockApp>, maxRounds?: number, roundTimeoutMs?: number, conversation?: string, onEvent?: (event: object) => void }} options
 * @returns transcript: { conversation, turns: [{ user, rounds, assistant, toolCalls, error }], totals }
 */
export async function runConversation({ questions, app, maxRounds = 16, roundTimeoutMs = 150_000, conversation, onEvent = () => {} }) {
  const started = Date.now();
  const totals = { rounds: 0, inputTokens: 0, outputTokens: 0, ms: 0 };
  const turns = [];
  let conv = conversation;
  try {
    if (!conv) conv = (await post('conversations', {}, 30_000)).id;
  } catch (error) {
    return { conversation: null, turns: [{ user: questions[0], rounds: [], assistant: [], toolCalls: [], error: String(error.message) }], totals };
  }
  onEvent({ type: 'conversation', id: conv });

  for (const question of questions) {
    const turn = { user: question, rounds: [], assistant: [], toolCalls: [], error: null };
    turns.push(turn);
    onEvent({ type: 'user', text: question });
    let input = question;

    for (let round = 1; round <= maxRounds; round += 1) {
      const t0 = Date.now();
      let response;
      try {
        response = await post('responses', { conversation: conv, input, store: true }, roundTimeoutMs);
      } catch (error) {
        turn.error = error.name === 'TimeoutError' ? `round ${round} timed out after ${roundTimeoutMs / 1000}s` : String(error.message);
        onEvent({ type: 'error', text: turn.error });
        break;
      }
      const ms = Date.now() - t0;
      const usage = response.usage ?? {};
      totals.rounds += 1;
      totals.inputTokens += usage.input_tokens ?? 0;
      totals.outputTokens += usage.output_tokens ?? 0;
      const entry = { status: response.status, ms, inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0, items: [] };
      turn.rounds.push(entry);
      onEvent({ type: 'round', round, ...entry });
      if (response.error || response.status === 'failed') {
        turn.error = `model round failed: ${JSON.stringify(response.error ?? {}).slice(0, 300)}`;
        onEvent({ type: 'error', text: turn.error });
        break;
      }

      const next = [];
      const answered = new Set((response.output ?? []).filter((i) => i.type === 'function_call_output').map((i) => i.call_id));
      for (const item of response.output ?? []) {
        switch (item.type) {
          case 'message': {
            const text = messageText(item);
            if (text) {
              turn.assistant.push(text);
              entry.items.push({ type: 'assistant', text });
              onEvent({ type: 'assistant', text });
            }
            break;
          }
          case 'function_call': {
            if (answered.has(item.call_id)) {
              entry.items.push({ type: 'harness', name: item.name, arguments: item.arguments });
              onEvent({ type: 'harness', name: item.name, arguments: item.arguments });
              break;
            }
            const output = app.runFunction(item.name, item.arguments);
            turn.toolCalls.push({ name: item.name, arguments: item.arguments, output });
            entry.items.push({ type: 'fn', name: item.name });
            onEvent({ type: 'fn', name: item.name, arguments: item.arguments, output });
            next.push({ type: 'function_call_output', call_id: item.call_id, output });
            break;
          }
          case 'mcp_approval_request': {
            const decision = app.gate();
            entry.items.push({ type: 'approval', name: item.name, approve: decision.approve });
            onEvent({ type: 'approval', name: item.name, approve: decision.approve });
            next.push({ type: 'mcp_approval_response', approval_request_id: item.id, approve: decision.approve, reason: decision.reason });
            break;
          }
          default:
            break;
        }
      }
      if (next.length === 0) break;
      input = next;
      if (round === maxRounds) turn.error = `no final answer within ${maxRounds} rounds`;
    }
    // After a failed turn the conversation may hold an unanswered call, so later questions cannot be sent.
    if (turn.error) break;
  }
  totals.ms = Date.now() - started;
  return { conversation: conv, turns, totals };
}
