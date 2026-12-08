import { describe, expect, it, vi } from 'vitest';

import {
  DENIED_APPROVAL_REASON,
  MAX_ITEMS_PER_TURN,
  MAX_MESSAGE_CHARS,
  MAX_ROUNDS,
  RESTART_NOTICE,
  RESTART_NOTICE_KEPT,
  runMessageLoop,
  type LoopHost,
  type LoopParams,
  type NoticeAction,
  type NoticeTone,
  type TraceEntry,
} from './loop';
import { MAX_TOOL_OUTPUT_CHARS } from './tools';
import type { AgentTransport, AgentTurnEvent, AgentTurnRequest, AgentTurnResult } from './transport';

type Round = Partial<AgentTurnResult> | ((request: AgentTurnRequest) => Partial<AgentTurnResult>);

function transportOf(...rounds: Round[]) {
  const requests: AgentTurnRequest[] = [];
  const queue = [...rounds];
  const transport: AgentTransport = {
    async turn(request) {
      requests.push(structuredClone(request));
      const next = queue.shift();
      if (next === undefined) throw new Error('No more scripted rounds.');
      const partial = typeof next === 'function' ? next(request) : next;
      return {
        conversationId: 'conv-1',
        responseId: `resp-${requests.length}`,
        status: 'completed',
        events: [],
        inputTokens: 100,
        outputTokens: 10,
        ...partial,
      };
    },
  };
  return { transport, requests };
}

const say = (text: string): AgentTurnEvent => ({ kind: 'assistant', text });
const fn = (id: string, name: string, args: unknown = {}): AgentTurnEvent => ({
  kind: 'function_call',
  id,
  name,
  argsJson: JSON.stringify(args),
});
const ask = (id: string, name = 'ExecuteQuery', args: unknown = {}): AgentTurnEvent => ({
  kind: 'approval_request',
  id,
  name,
  serverLabel: 'fabriciq_query',
  argsJson: JSON.stringify(args),
});
const skill = (name: string): AgentTurnEvent => ({
  kind: 'mcp_call',
  serverLabel: 'harness',
  name: 'skill',
  argsJson: JSON.stringify({ name }),
});

function makeHost() {
  const state = {
    assistant: [] as string[],
    traces: new Map<string, TraceEntry>(),
    notices: [] as { tone: NoticeTone; text: string; action?: NoticeAction }[],
    inputTokens: 0,
    outputTokens: 0,
    dirty: false,
    restarts: 0,
    conversationId: undefined as string | undefined,
    cancelled: false,
    activities: [] as (string | null)[],
  };
  let counter = 0;
  const host: LoopHost = {
    conversationId: () => state.conversationId,
    setConversationId: (id) => {
      state.conversationId = id;
    },
    cancelled: () => state.cancelled,
    assistant: (text) => state.assistant.push(text),
    trace: (entry) => {
      counter += 1;
      state.traces.set(`t${counter}`, { ...entry });
      return `t${counter}`;
    },
    updateTrace: (id, change) => {
      const current = state.traces.get(id);
      if (current) state.traces.set(id, { ...current, ...change });
    },
    notice: (tone, text, action) => state.notices.push({ tone, text, action }),
    usage: (input, output) => {
      state.inputTokens += input;
      state.outputTokens += output;
    },
    activity: (text) => state.activities.push(text),
    markDirty: () => {
      state.dirty = true;
    },
    restartConversation: () => {
      state.restarts += 1;
      state.conversationId = undefined;
      state.dirty = false;
    },
  };
  return { host, state, traces: () => [...state.traces.values()] };
}

function run(options: {
  rounds: Round[];
  runTool?: LoopParams['runTool'];
  text?: string;
  host?: ReturnType<typeof makeHost>;
  planChanged?: () => boolean;
}) {
  const hostBundle = options.host ?? makeHost();
  const { transport, requests } = transportOf(...options.rounds);
  const runTool = options.runTool ?? vi.fn(async () => '{"ok":true}');
  const outcome = runMessageLoop({
    text: options.text ?? 'Hello',
    transport,
    runTool,
    host: hostBundle.host,
    planChanged: options.planChanged,
  });
  return { outcome, requests, runTool, ...hostBundle };
}

describe('runMessageLoop', () => {
  it('sends the message, shows the answer and the usage, and remembers the conversation', async () => {
    const t = run({ rounds: [{ events: [say('Hi there'), say('  ')], inputTokens: 1200, outputTokens: 80 }], text: 'Estimate F64' });
    expect(await t.outcome).toBe('completed');
    expect(t.requests).toEqual([{ items: [{ kind: 'message', text: 'Estimate F64' }] }]);
    expect(t.state.assistant).toEqual(['Hi there']);
    expect(t.state.conversationId).toBe('conv-1');
    expect([t.state.inputTokens, t.state.outputTokens]).toEqual([1200, 80]);
    expect(t.state.dirty).toBe(false);
    expect(t.state.activities.at(-1)).toBeNull();
  });

  it('runs the tools the agent asked for and sends their results in the next round', async () => {
    const runTool = vi.fn(async (name: string) => `{"tool":"${name}"}`);
    const t = run({
      runTool,
      rounds: [
        { events: [say('Let me look.'), fn('c1', 'get_scenario')] },
        (request) => {
          expect(request.conversationId).toBe('conv-1');
          return { events: [say('All done.')] };
        },
      ],
    });
    expect(await t.outcome).toBe('completed');
    expect(runTool).toHaveBeenCalledWith('get_scenario', '{}');
    expect(t.requests[1]).toEqual({
      conversationId: 'conv-1',
      items: [{ kind: 'function_output', callId: 'c1', output: '{"tool":"get_scenario"}' }],
    });
    expect(t.state.assistant).toEqual(['Let me look.', 'All done.']);
    expect(t.traces()).toEqual([
      { origin: 'app', name: 'get_scenario', argsJson: '{}', status: 'done', resultPreview: '{"tool":"get_scenario"}' },
    ]);
    expect(t.state.inputTokens).toBe(200);
  });

  it('runs several tools one after the other and answers them in the order they were asked', async () => {
    const started: string[] = [];
    const finished: string[] = [];
    const runTool = async (name: string) => {
      started.push(name);
      await new Promise((resolve) => setTimeout(resolve, name === 'get_scenario' ? 15 : 1));
      finished.push(name);
      return JSON.stringify({ name });
    };
    const t = run({
      runTool,
      rounds: [{ events: [fn('a', 'get_scenario'), fn('b', 'run_forecast'), fn('c', 'get_capacity_baseline')] }, { events: [say('ok')] }],
    });
    await t.outcome;
    expect(started).toEqual(['get_scenario', 'run_forecast', 'get_capacity_baseline']);
    expect(finished).toEqual(started);
    expect(t.requests[1].items.map((i) => i.callId)).toEqual(['a', 'b', 'c']);
  });

  it('keeps tool results under 8 KB and survives a tool that throws', async () => {
    const t = run({
      runTool: async (name) => {
        if (name === 'run_forecast') throw new Error('boom: secret');
        return JSON.stringify({ ok: true, big: 'x'.repeat(30_000) });
      },
      rounds: [{ events: [fn('a', 'get_scenario'), fn('b', 'run_forecast')] }, { events: [say('ok')] }],
    });
    expect(await t.outcome).toBe('completed');
    const [big, thrown] = t.requests[1].items;
    expect(big.output?.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS);
    expect(JSON.parse(big.output ?? '')).toMatchObject({ truncated: true });
    expect(thrown.output).toBe('{"ok":false,"error":"The tool failed."}');
    expect(t.traces().map((trace) => trace.status)).toEqual(['failed', 'failed']);
  });

  it('flags a tool that reported a problem', async () => {
    const t = run({
      runTool: async (name) => (name === 'propose_scenario_patch' ? '{"decision":"invalid","detail":"x"}' : '{"decision":"rejected","detail":"y"}'),
      rounds: [{ events: [fn('a', 'propose_scenario_patch'), fn('b', 'propose_scenario_patch')] }, { events: [say('ok')] }],
    });
    await t.outcome;
    expect(t.traces().map((trace) => trace.status)).toEqual(['failed', 'failed']);
  });

  it('does not flag a proposal that changed nothing: the plan already had it, which is not a problem', async () => {
    const t = run({
      runTool: async () => '{"decision":"unchanged","detail":"The plan already has these values."}',
      rounds: [{ events: [fn('a', 'propose_scenario_patch')] }, { events: [say('ok')] }],
    });
    await t.outcome;
    expect(t.traces().map((trace) => trace.status)).toEqual(['done']);
  });

  it('shows the skills the harness loads as activity, without answering anything', async () => {
    const runTool = vi.fn();
    const t = run({
      runTool,
      rounds: [{ events: [skill('fabric-ai-cu-forecast'), say('Hello.')] }],
    });
    expect(await t.outcome).toBe('completed');
    expect(runTool).not.toHaveBeenCalled();
    expect(t.requests).toHaveLength(1);
    expect(t.traces()).toEqual([
      {
        origin: 'harness',
        serverLabel: 'harness',
        name: 'skill',
        argsJson: '{"name":"fabric-ai-cu-forecast"}',
        resultPreview: undefined,
        status: 'done',
      },
    ]);
  });

  it('keeps going after harness activity and function calls in the same round', async () => {
    const runTool = vi.fn(async () => '{"ok":true}');
    const t = run({
      runTool,
      rounds: [{ events: [skill('fabric-ai-cu-forecast'), fn('c1', 'get_scenario')] }, { events: [say('Done.')] }],
    });
    expect(await t.outcome).toBe('completed');
    expect(runTool).toHaveBeenCalledTimes(1);
    expect(t.requests[1].items).toHaveLength(1);
  });

  it('denies every approval request, because the agent has no tools that need one', async () => {
    const t = run({
      rounds: [
        { events: [ask('r1', 'ExecuteQuery', { artifactId: 'a' }), fn('c1', 'get_scenario'), ask('r2', 'create_item')] },
        { events: [say('ok')] },
      ],
    });
    expect(await t.outcome).toBe('completed');
    expect(t.requests[1].items).toEqual([
      { kind: 'approval', approvalRequestId: 'r1', approve: false, reason: DENIED_APPROVAL_REASON },
      { kind: 'function_output', callId: 'c1', output: '{"ok":true}' },
      { kind: 'approval', approvalRequestId: 'r2', approve: false, reason: DENIED_APPROVAL_REASON },
    ]);
    expect(t.traces().filter((trace) => trace.status === 'denied')).toHaveLength(2);
    expect(t.traces()[1]).toMatchObject({ origin: 'mcp', name: 'ExecuteQuery', status: 'denied', note: DENIED_APPROVAL_REASON });
  });

  describe('when something goes wrong', () => {
    it('shows the message of a failed round and starts a new conversation next time', async () => {
      const t = run({
        rounds: [{ events: [fn('c1', 'get_scenario')] }, { status: 'failed', errorCode: 'bad_gateway', errorMessage: 'The advisor service returned an error (502). Try again.' }],
      });
      expect(await t.outcome).toBe('failed');
      expect(t.state.dirty).toBe(true);
      expect(t.state.notices).toEqual([
        { tone: 'error', text: 'The advisor service returned an error (502). Try again. Your next message starts a new conversation.', action: undefined },
      ]);
    });

    it('offers a new conversation when the old one cannot continue', async () => {
      for (const code of ['bad_request', 'not_found']) {
        const t = run({
          rounds: [{ status: 'failed', errorCode: code, errorMessage: 'The advisor could not process that request. Start a new conversation.' }],
        });
        expect(await t.outcome).toBe('failed');
        expect(t.state.notices).toEqual([
          { tone: 'error', text: 'The advisor could not process that request. Start a new conversation.', action: 'new-conversation' },
        ]);
        expect(t.state.dirty).toBe(true);
        expect(t.state.restarts).toBe(0);
      }
    });

    it('keeps the conversation when the first round was refused before the agent saw it', async () => {
      const t = run({ rounds: [{ status: 'failed', errorCode: 'rate_limited', errorMessage: 'The model is busy. Wait a few seconds and try again.' }] });
      expect(await t.outcome).toBe('failed');
      expect(t.state.dirty).toBe(false);
      expect(t.state.restarts).toBe(0);
      expect(t.state.notices[0].text).toBe('The model is busy. Wait a few seconds and try again.');
    });

    it('does not show the raw error of a transport that threw', async () => {
      const host = makeHost();
      const outcome = await runMessageLoop({
        text: 'Hi',
        host: host.host,
        runTool: async () => '{}',
        transport: {
          turn: async () => {
            throw new TypeError('Failed to fetch https://secret.example/token=abc');
          },
        },
      });
      expect(outcome).toBe('failed');
      expect(host.state.notices[0].text).toMatch(/could not be reached/);
      expect(JSON.stringify(host.state.notices)).not.toMatch(/secret|token/);
    });

    it('says so when the agent stopped early or wrote nothing', async () => {
      const incomplete = run({ rounds: [{ status: 'incomplete', events: [say('Half an answ')] }] });
      expect(await incomplete.outcome).toBe('completed');
      expect(incomplete.state.notices).toEqual([{ tone: 'warning', text: 'The advisor stopped before it finished. Ask it to continue.', action: undefined }]);

      const silent = run({ rounds: [{ events: [skill('fabric-ai-cu-forecast')] }] });
      await silent.outcome;
      expect(silent.state.notices[0].text).toMatch(/finished without writing an answer/);
    });

    it('stops after sixteen rounds and does not run the tools of the last one', async () => {
      expect(MAX_ROUNDS).toBe(16);
      const runTool = vi.fn(async () => '{"ok":true}');
      const t = run({
        runTool,
        rounds: Array.from({ length: MAX_ROUNDS }, (_, i) => ({ events: [fn(`c${i}`, 'get_scenario')] })),
      });
      expect(await t.outcome).toBe('round-limit');
      expect(t.requests).toHaveLength(MAX_ROUNDS);
      expect(runTool).toHaveBeenCalledTimes(MAX_ROUNDS - 1);
      expect(t.state.dirty).toBe(true);
      expect(t.state.notices[0].text).toMatch(/more than 16 steps/);
    });

    it('refuses a round with more actions than one call can carry', async () => {
      const calls = Array.from({ length: MAX_ITEMS_PER_TURN + 1 }, (_, i) => fn(`c${i}`, 'get_scenario'));
      const runTool = vi.fn();
      const t = run({ runTool, rounds: [{ events: calls }] });
      expect(await t.outcome).toBe('failed');
      expect(runTool).not.toHaveBeenCalled();
      expect(t.state.dirty).toBe(true);
    });

    it('does not guess at a request it cannot answer', async () => {
      const runTool = vi.fn();
      const t = run({ runTool, rounds: [{ events: [{ kind: 'function_call', name: 'get_scenario' }] }] });
      expect(await t.outcome).toBe('failed');
      expect(runTool).not.toHaveBeenCalled();
      expect(t.state.dirty).toBe(true);
    });
  });

  describe('a conversation that got stuck', () => {
    it.each(['timeout', 'upstream_error'])('starts a new conversation after %s and asks again once', async (code) => {
      const t = run({
        text: 'How much capacity do I need?',
        rounds: [
          { events: [say('Let me check.'), fn('c1', 'get_scenario')] },
          { status: 'failed', errorCode: code, errorMessage: 'The advisor took too long.' },
          { conversationId: 'conv-2', events: [say('F64 is enough.')] },
        ],
      });
      expect(await t.outcome).toBe('completed');

      expect(t.state.restarts).toBe(1);
      expect(t.state.notices).toEqual([{ tone: 'warning', text: RESTART_NOTICE, action: undefined }]);
      expect(RESTART_NOTICE).toBe('The advisor got stuck, so I started a new conversation. Your plan is unchanged.');
      expect(t.state.dirty).toBe(false);
      expect(t.state.conversationId).toBe('conv-2');

      expect(t.requests).toHaveLength(3);
      expect(t.requests[2].conversationId).toBeUndefined();
      expect(t.requests[2].items).toHaveLength(1);
      const item = t.requests[2].items[0];
      expect(item.kind).toBe('message');
      expect(item.text).toMatch(/^How much capacity do I need\?\n\n\(The app started a new conversation because the earlier one got stuck\. Steps already done: get_scenario\.\)$/);
      expect(t.state.assistant).toEqual(['Let me check.', 'F64 is enough.']);
    });

    it('does not run the tools of the round that failed', async () => {
      const runTool = vi.fn(async () => '{"ok":true}');
      const t = run({
        runTool,
        rounds: [
          { status: 'failed', errorCode: 'timeout', events: [fn('c1', 'run_forecast')] },
          { events: [say('Back.')] },
        ],
      });
      await t.outcome;
      expect(runTool).not.toHaveBeenCalled();
    });

    it('says the approved changes are kept when the plan was changed, and tells the agent', async () => {
      const t = run({
        planChanged: () => true,
        rounds: [
          { status: 'failed', errorCode: 'timeout', errorMessage: 'The advisor took too long.' },
          { events: [say('Fine.')] },
        ],
      });
      await t.outcome;
      expect(t.state.notices).toEqual([{ tone: 'warning', text: RESTART_NOTICE_KEPT, action: undefined }]);
      expect(t.requests[1].items[0].text).toMatch(/The admin already applied a change, so call get_scenario first\.\)$/);
    });

    it('lists each step once and keeps the recap on one line', async () => {
      const t = run({
        rounds: [
          { events: [fn('a', 'get_scenario'), fn('b', 'find_semantic_models')] },
          { events: [fn('c', 'get_scenario')] },
          { status: 'failed', errorCode: 'upstream_error' },
          { events: [say('ok')] },
        ],
      });
      await t.outcome;
      const text = t.requests[3].items[0].text ?? '';
      expect(text).toContain('Steps already done: get_scenario, find_semantic_models.');
      expect(text.split('\n\n')[1]).not.toContain('\n');
    });

    it('tells the new conversation that the test queries already ran, so they are not planned and run again', async () => {
      const runTool = vi.fn(async (name: string) => (name === 'plan_probes' ? '{"planId":"p1","approved":true,"executed":24,"failed":0,"skipped":0}' : '{"ok":true}'));
      const t = run({
        runTool,
        rounds: [{ events: [fn('a', 'get_scenario'), fn('b', 'plan_probes')] }, { status: 'failed', errorCode: 'upstream_error' }, { events: [say('ok')] }],
      });
      await t.outcome;
      const text = t.requests[2].items[0].text ?? '';
      expect(text).toContain('Steps already done: get_scenario, plan_probes. The test queries already ran, and the app reads what they cost by itself: do not plan or run them again.)');
      expect(text.split('\n\n')[1]).not.toContain('\n');
    });

    it('does not say the test queries ran when the plan was refused or declined', async () => {
      for (const answer of ['{"ok":false,"error":"The plan does not spread over the model yet."}', '{"planId":"p1","approved":false,"declined":true}', '{"planId":"p1","approved":true,"executed":0,"failed":0,"skipped":24}']) {
        const t = run({
          runTool: vi.fn(async () => answer),
          rounds: [{ events: [fn('a', 'plan_probes')] }, { status: 'failed', errorCode: 'timeout' }, { events: [say('ok')] }],
        });
        await t.outcome;
        expect(t.requests[2].items[0].text).not.toContain('already ran');
      }
    });

    it('asks only once per message: a second failure is shown', async () => {
      const t = run({
        rounds: [
          { status: 'failed', errorCode: 'timeout', errorMessage: 'The advisor took too long.' },
          { status: 'failed', errorCode: 'timeout', errorMessage: 'The advisor took too long.' },
          { events: [say('never')] },
        ],
      });
      expect(await t.outcome).toBe('failed');
      expect(t.requests).toHaveLength(2);
      expect(t.state.restarts).toBe(1);
      expect(t.state.dirty).toBe(true);
      expect(t.state.notices.map((n) => n.tone)).toEqual(['warning', 'error']);
      expect(t.state.notices[1].text).toBe('The advisor took too long. Your next message starts a new conversation.');
    });

    it('does not start over for other failures', async () => {
      for (const code of ['network', 'forbidden', 'client_error', 'agent_error']) {
        const t = run({ rounds: [{ status: 'failed', errorCode: code, errorMessage: 'x' }, { events: [say('never')] }] });
        expect(await t.outcome).toBe('failed');
        expect(t.requests).toHaveLength(1);
        expect(t.state.restarts).toBe(0);
      }
    });

    it('does not start over on the last round, which could not be answered anyway', async () => {
      const rounds: Round[] = Array.from({ length: MAX_ROUNDS - 1 }, (_, i) => ({ events: [fn(`c${i}`, 'get_scenario')] }));
      rounds.push({ status: 'failed', errorCode: 'timeout', errorMessage: 'The advisor took too long.' });
      const t = run({ rounds });
      expect(await t.outcome).toBe('failed');
      expect(t.state.restarts).toBe(0);
      expect(t.state.notices.at(-1)?.tone).toBe('error');
    });

    it('keeps the message within what the function accepts', async () => {
      const t = run({
        text: 'x'.repeat(MAX_MESSAGE_CHARS),
        rounds: [{ status: 'failed', errorCode: 'timeout' }, { events: [say('ok')] }],
      });
      await t.outcome;
      expect((t.requests[1].items[0].text ?? '').length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    });

    it('counts the rounds of both conversations against the limit', async () => {
      const rounds: Round[] = [{ status: 'failed', errorCode: 'timeout' }];
      for (let i = 0; i < MAX_ROUNDS; i += 1) rounds.push({ events: [fn(`c${i}`, 'get_scenario')] });
      const t = run({ rounds });
      expect(await t.outcome).toBe('round-limit');
      expect(t.requests).toHaveLength(MAX_ROUNDS);
    });
  });

  describe('stopping', () => {
    it('drops the answer of a round that comes back after Stop and marks the conversation dirty', async () => {
      const host = makeHost();
      const runTool = vi.fn();
      const t = run({
        host,
        runTool,
        rounds: [
          () => {
            host.state.cancelled = true;
            return { events: [say('Late answer'), fn('c1', 'get_scenario')] };
          },
        ],
      });
      expect(await t.outcome).toBe('cancelled');
      expect(host.state.assistant).toEqual([]);
      expect(runTool).not.toHaveBeenCalled();
      expect(host.state.dirty).toBe(true);
      expect(t.requests).toHaveLength(1);
    });

    it('does not send anything further when Stop arrives while a tool runs', async () => {
      const host = makeHost();
      const runTool = vi.fn(async (name: string) => {
        if (name === 'get_scenario') host.state.cancelled = true;
        return '{"ok":true}';
      });
      const t = run({ host, runTool, rounds: [{ events: [fn('a', 'get_scenario'), fn('b', 'run_forecast')] }, { events: [say('never')] }] });
      expect(await t.outcome).toBe('cancelled');
      expect(runTool).toHaveBeenCalledTimes(1);
      expect(t.requests).toHaveLength(1);
      expect(host.state.dirty).toBe(true);
    });

    it('does not start over after Stop', async () => {
      const host = makeHost();
      const t = run({
        host,
        rounds: [
          () => {
            host.state.cancelled = true;
            return { status: 'failed', errorCode: 'timeout' };
          },
        ],
      });
      expect(await t.outcome).toBe('cancelled');
      expect(host.state.restarts).toBe(0);
    });
  });
});
