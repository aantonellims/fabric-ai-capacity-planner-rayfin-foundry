/**
 * The tool loop for one user message. One model round is one `agentTurn` call: the loop shows what
 * the agent said and did, runs the function tools it asked for and sends their results back until a
 * round asks for nothing more (at most 16 rounds). All of the agent's tools are function tools that
 * run in the browser; it has no server-side tools whose calls would need approving.
 *
 * The loop knows nothing about React: it reports through a `LoopHost`.
 */
import { capToolOutput } from './tools';
import {
  describeTransportError,
  failedTurn,
  type AgentInputItem,
  type AgentTransport,
  type AgentTurnRequest,
  type AgentTurnResult,
} from './transport';

/** Planning, forecasting and explaining take several steps, and every tool call is a round. */
export const MAX_ROUNDS = 16;
/** The `agentTurn` function accepts at most this many items per call. */
export const MAX_ITEMS_PER_TURN = 20;
/** The function refuses longer messages. */
export const MAX_MESSAGE_CHARS = 8_000;

export const DENIED_APPROVAL_REASON = 'The app does not approve tool calls on the agent’s side. Use the app’s function tools instead.';
export const RESTART_NOTICE = 'The advisor got stuck, so I started a new conversation. Your plan is unchanged.';
export const RESTART_NOTICE_KEPT =
  'The advisor got stuck, so I started a new conversation. The changes you already approved are kept.';

export type NoticeTone = 'info' | 'warning' | 'error';
export type NoticeAction = 'new-conversation';

export interface TraceEntry {
  /**
   * `app`: one of the app's function tools. `harness`: a step the agent's runtime took itself, such as
   * loading a skill. `mcp`: a tool on the agent's side, which the agent is not supposed to have.
   */
  origin: 'app' | 'harness' | 'mcp';
  serverLabel?: string;
  name: string;
  argsJson?: string;
  resultPreview?: string;
  status: 'running' | 'done' | 'failed' | 'denied';
  /** Why the app denied a call, or what went wrong. */
  note?: string;
}

/** Everything the loop shows or records, so a UI or a test can follow it. */
export interface LoopHost {
  conversationId(): string | undefined;
  setConversationId(id: string): void;
  /** True once the admin pressed Stop, or the conversation went away. */
  cancelled(): boolean;
  assistant(text: string): void;
  /** Adds a tool row and returns its id. */
  trace(entry: TraceEntry): string;
  updateTrace(id: string, change: Partial<TraceEntry>): void;
  notice(tone: NoticeTone, text: string, action?: NoticeAction): void;
  usage(inputTokens: number, outputTokens: number): void;
  activity(text: string | null): void;
  /** The server side conversation may be out of step: the next message must start a new one. */
  markDirty(): void;
  /** Drops the server side conversation: the next round starts a fresh one. */
  restartConversation(): void;
}

export interface LoopParams {
  text: string;
  transport: AgentTransport;
  /** Runs one function tool and returns its JSON result. Must not throw. */
  runTool(name: string, argsJson: string): Promise<string>;
  host: LoopHost;
  /** True once the admin approved a change to the plan during this message. */
  planChanged?: () => boolean;
}

export type LoopOutcome = 'completed' | 'failed' | 'cancelled' | 'round-limit';

/** Failures that happen before the agent saw anything, so the conversation is still in step. */
const HARMLESS_FAILURES = new Set(['rate_limited', 'unauthorized', 'forbidden']);

/** A round that fails like this leaves the Foundry conversation unusable. */
const RESTART_FAILURES = new Set(['timeout', 'upstream_error']);

const ACTIVITY_TOOL: Record<string, string> = {
  get_scenario: 'Reading the plan…',
  get_capacity_baseline: 'Reading the capacity load…',
  find_semantic_models: 'Searching for semantic models…',
  inspect_semantic_model: 'Inspecting the model…',
  find_filter_values: 'Looking up values…',
  propose_scenario_patch: 'Waiting for your decision…',
  run_forecast: 'Running the forecast…',
  plan_probes: 'Waiting for your decision…',
  read_probe_costs: 'Reading probe costs…',
};

function cut(text: string | undefined, max: number): string | undefined {
  if (text === undefined) return undefined;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function failureMessage(result: AgentTurnResult): string {
  const message = result.errorMessage?.trim();
  if (message) return message.length > 300 ? `${message.slice(0, 300)}…` : message;
  return 'The advisor could not answer. Try again.';
}

function toolFailed(output: string): boolean {
  try {
    const parsed: unknown = JSON.parse(output);
    if (typeof parsed !== 'object' || parsed === null) return false;
    const record = parsed as { ok?: unknown; decision?: unknown };
    return record.ok === false || record.decision === 'invalid';
  } catch {
    return true;
  }
}

/** True when a `plan_probes` result says the admin approved the plan and queries of it ran. */
function probesRanIn(output: string): boolean {
  try {
    const result = JSON.parse(output) as { approved?: unknown; executed?: unknown };
    return result.approved === true && typeof result.executed === 'number' && result.executed > 0;
  } catch {
    return false;
  }
}

/** The message for a fresh conversation: the admin's words plus one line on what already happened. */
function restartMessage(text: string, steps: string[], planChanged: boolean, probesRan: boolean): string {
  const done = [...new Set(steps)].slice(0, 8);
  const recap =
    `(The app started a new conversation because the earlier one got stuck.` +
    `${done.length > 0 ? ` Steps already done: ${done.join(', ')}.` : ''}` +
    `${probesRan ? ' The test queries already ran, and the app reads what they cost by itself: do not plan or run them again.' : ''}` +
    `${planChanged ? ' The admin already applied a change, so call get_scenario first.' : ''})`;
  return `${text.slice(0, Math.max(0, MAX_MESSAGE_CHARS - recap.length - 2))}\n\n${recap}`;
}

/** A transport should never throw; if one does, the round fails with a message that is safe to show. */
async function takeTurn(transport: AgentTransport, request: AgentTurnRequest): Promise<AgentTurnResult> {
  try {
    const result = await transport.turn(request);
    return Array.isArray(result?.events)
      ? result
      : failedTurn(request.conversationId, 'bad_response', 'The advisor sent an answer the app could not read.');
  } catch (error) {
    const failure = describeTransportError(error);
    return failedTurn(request.conversationId, failure.code, failure.message);
  }
}

interface FunctionCall {
  order: number;
  id: string;
  name: string;
  argsJson: string;
}

interface ApprovalRequest {
  order: number;
  id: string;
  name: string;
  argsJson: string;
}

export async function runMessageLoop(params: LoopParams): Promise<LoopOutcome> {
  const { transport, host, runTool } = params;
  let items: AgentInputItem[] = [{ kind: 'message', text: params.text }];
  let wrote = false;
  let restarted = false;
  /** The function tools run for this message, for the recap if the conversation has to restart. */
  const ran: string[] = [];
  /** True once test queries of this message ran: a restart must not plan them again. */
  let probesRan = false;

  const cancelled = (): LoopOutcome => {
    host.markDirty();
    return 'cancelled';
  };

  try {
    for (let round = 1; round <= MAX_ROUNDS; round += 1) {
      host.activity(round === 1 ? 'Asking the advisor…' : 'The advisor is working…');
      const result = await takeTurn(transport, { conversationId: host.conversationId(), items });
      if (host.cancelled()) return cancelled();

      host.usage(result.inputTokens, result.outputTokens);
      if (result.conversationId) host.setConversationId(result.conversationId);

      const calls: FunctionCall[] = [];
      const approvals: ApprovalRequest[] = [];
      let malformed = false;
      let order = 0;

      for (const event of result.events) {
        switch (event.kind) {
          case 'assistant': {
            const text = event.text?.trim();
            if (text) {
              host.assistant(text);
              wrote = true;
            }
            break;
          }
          case 'notice':
            if (event.text) host.notice('info', event.text);
            break;
          case 'mcp_call':
            // The harness reports its own steps (loading a skill) this way; they need no answer.
            host.trace({
              origin: event.serverLabel === 'harness' ? 'harness' : 'mcp',
              serverLabel: event.serverLabel,
              name: event.name ?? 'tool',
              argsJson: cut(event.argsJson, 1_500),
              resultPreview: cut(event.text, 600),
              status: event.failed === true ? 'failed' : 'done',
            });
            break;
          case 'function_call':
            order += 1;
            if (event.id && event.name) {
              calls.push({ order, id: event.id, name: event.name, argsJson: event.argsJson ?? '' });
            } else {
              malformed = true;
            }
            break;
          case 'approval_request':
            order += 1;
            if (event.id) {
              approvals.push({ order, id: event.id, name: event.name ?? '', argsJson: event.argsJson ?? '' });
            } else {
              malformed = true;
            }
            break;
          default:
            break;
        }
      }

      if (result.status === 'failed') {
        if (!restarted && round < MAX_ROUNDS && RESTART_FAILURES.has(result.errorCode ?? '')) {
          // The conversation cannot continue. Start a fresh one with the same request, once.
          restarted = true;
          host.restartConversation();
          const kept = params.planChanged?.() === true;
          host.notice('warning', kept ? RESTART_NOTICE_KEPT : RESTART_NOTICE);
          items = [{ kind: 'message', text: restartMessage(params.text, ran, kept, probesRan) }];
          continue;
        }

        const harmless = round === 1 && HARMLESS_FAILURES.has(result.errorCode ?? '');
        if (!harmless) host.markDirty();
        const message = failureMessage(result);
        host.notice(
          'error',
          harmless || /new conversation/i.test(message)
            ? message
            : `${message} Your next message starts a new conversation.`,
          result.errorCode === 'bad_request' || result.errorCode === 'not_found' ? 'new-conversation' : undefined
        );
        return 'failed';
      }

      if (malformed) {
        host.notice('error', 'The advisor sent a request the app could not read. Your next message starts a new conversation.');
        host.markDirty();
        return 'failed';
      }

      if (calls.length === 0 && approvals.length === 0) {
        if (result.status === 'incomplete') {
          host.notice('warning', 'The advisor stopped before it finished. Ask it to continue.');
        } else if (!wrote) {
          host.notice('info', 'The advisor finished without writing an answer. Try asking again.');
        }
        return 'completed';
      }

      if (round === MAX_ROUNDS) {
        host.notice(
          'warning',
          `The advisor needed more than ${MAX_ROUNDS} steps for this message, so it was stopped. Try a narrower request. Your next message starts a new conversation.`
        );
        host.markDirty();
        return 'round-limit';
      }
      if (calls.length + approvals.length > MAX_ITEMS_PER_TURN) {
        host.notice('error', 'The advisor asked for too many actions at once. Your next message starts a new conversation.');
        host.markDirty();
        return 'failed';
      }

      const answers: { order: number; item: AgentInputItem }[] = [];

      for (const call of calls) {
        const traceId = host.trace({
          origin: 'app',
          name: call.name,
          argsJson: cut(call.argsJson, 1_500),
          status: 'running',
        });
        host.activity(ACTIVITY_TOOL[call.name] ?? 'Running a tool…');
        let output: string;
        try {
          const raw = await runTool(call.name, call.argsJson);
          if (call.name === 'plan_probes' && probesRanIn(raw)) probesRan = true;
          output = capToolOutput(raw);
        } catch {
          output = JSON.stringify({ ok: false, error: 'The tool failed.' });
        }
        if (host.cancelled()) return cancelled();
        ran.push(call.name);
        host.updateTrace(traceId, {
          status: toolFailed(output) ? 'failed' : 'done',
          resultPreview: cut(output, 600),
        });
        answers.push({ order: call.order, item: { kind: 'function_output', callId: call.id, output } });
      }

      // The agent has no server-side tools, so an approval request is unexpected: answer no.
      for (const request of approvals) {
        host.trace({
          origin: 'mcp',
          name: request.name || 'tool',
          argsJson: cut(request.argsJson, 1_500),
          status: 'denied',
          note: DENIED_APPROVAL_REASON,
        });
        answers.push({
          order: request.order,
          item: { kind: 'approval', approvalRequestId: request.id, approve: false, reason: DENIED_APPROVAL_REASON },
        });
      }

      items = answers.sort((a, b) => a.order - b.order).map((a) => a.item);
    }
    return 'round-limit';
  } finally {
    host.activity(null);
  }
}
