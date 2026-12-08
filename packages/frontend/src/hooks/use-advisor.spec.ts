import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetEventsConnection } from '@/hooks/use-events-connection';
import { costedProfile, costedScenario as defaultScenario } from '@/test/costed';
import { daxFromMean, daxMean } from '@/lib/planner/dax-cost';
import { withModelWorkloads } from '@/lib/flow/workloads';
import { getEventsConnection } from '@/lib/flow/events-connection';
import { fetchEventsConnection } from '@/lib/flow/events-source';
import type { Scenario } from '@/lib/planner/types';
import type { ProbeCostResult } from '@/lib/advisor/contracts';
import { RESTART_NOTICE, RESTART_NOTICE_KEPT } from '@/lib/advisor/loop';
import {
  STUB_MODEL_ID,
  createStubServices,
  type AdvisorServices,
  type ProbePlanView,
  type ProbeRunHooks,
  type ProbeRunSummary,
} from '@/lib/advisor/services';
import type { AgentTransport, AgentTurnEvent, AgentTurnRequest, AgentTurnResult } from '@/lib/advisor/transport';

import { useAdvisor, type AdvisorApi, type ChatMessage, type ProbePlanCardData } from './use-advisor';

type Round = Partial<AgentTurnResult> | ((request: AgentTurnRequest) => Partial<AgentTurnResult> | Promise<Partial<AgentTurnResult>>);

const say = (text: string): AgentTurnEvent => ({ kind: 'assistant', text });
const fn = (id: string, name: string, args: unknown = {}): AgentTurnEvent => ({
  kind: 'function_call',
  id,
  name,
  argsJson: JSON.stringify(args),
});

function scripted(...rounds: Round[]) {
  const requests: AgentTurnRequest[] = [];
  const queue = [...rounds];
  const turn = vi.fn(async (request: AgentTurnRequest): Promise<AgentTurnResult> => {
    requests.push(structuredClone(request));
    const next = queue.shift();
    if (next === undefined) throw new Error('No more scripted rounds.');
    const partial = typeof next === 'function' ? await next(request) : next;
    return {
      conversationId: 'conv-1',
      responseId: 'r',
      status: 'completed',
      events: [],
      inputTokens: 100,
      outputTokens: 10,
      ...partial,
    };
  });
  const transport: AgentTransport = { turn };
  return { transport, requests, turn };
}

function setup(rounds: Round[], options: { services?: Partial<AdvisorServices>; factory?: boolean; scenario?: Scenario } = {}) {
  const { transport, requests, turn } = scripted(...rounds);
  const createTransport = vi.fn(() => transport);
  let scenario: Scenario = options.scenario ?? defaultScenario();
  scenario.policy = { ...scenario.policy, runs: 30 };
  const applied: { scenario: Scenario; title: string; skuChanged: boolean; by?: 'advisor' | 'admin' }[] = [];
  const services = createStubServices(options.services);

  const hook = renderHook(
    (props: { scenario: Scenario }) =>
      useAdvisor({
        transport: options.factory === false ? transport : createTransport,
        services,
        scenario: props.scenario,
        getScenario: () => scenario,
        applyScenario: (next, info) => {
          scenario = next;
          applied.push({ scenario: next, title: info.title, skuChanged: info.skuChanged, ...(info.by ? { by: info.by } : {}) });
        },
      }),
    { initialProps: { scenario } }
  );
  const advisor = (): AdvisorApi => hook.result.current;
  /** Starts a message; the loop may wait for the admin, so tests wait for what they expect. */
  const send = (text: string) => {
    act(() => {
      void advisor().send(text);
    });
  };
  return {
    ...hook,
    advisor,
    send,
    requests,
    turn,
    createTransport,
    applied,
    scenario: () => scenario,
    syncScenario: () => hook.rerender({ scenario }),
  };
}

const kinds = (messages: ChatMessage[]) => messages.map((m) => m.kind);
const noopFinish = () => undefined;
const pendingCard = (advisor: AdvisorApi) => advisor.pending as NonNullable<AdvisorApi['pending']>;
const probeCard = (advisor: AdvisorApi): ProbePlanCardData => {
  const message = advisor.messages.find((m) => m.kind === 'probe-plan');
  if (message?.kind !== 'probe-plan') throw new Error('no probe card');
  return message.card;
};

describe('useAdvisor', () => {
  it('starts empty and does not create the transport until a message is sent', () => {
    const t = setup([]);
    expect(t.advisor()).toMatchObject({
      messages: [],
      busy: false,
      pending: null,
      activity: null,
      usage: { inputTokens: 0, outputTokens: 0 },
      evidenceLevel: 'L0',
      loadSource: { source: 'manual', stale: false },
      modelProfile: null,
      modelOutline: null,
      lastBaselineInfo: null,
    });
    expect(t.createTransport).not.toHaveBeenCalled();
    expect(t.turn).not.toHaveBeenCalled();
  });

  it('shows the message and the answer, counts tokens and keeps the conversation', async () => {
    const t = setup([{ events: [say('First answer')], inputTokens: 1000, outputTokens: 50 }, { events: [say('Second answer')], inputTokens: 1500, outputTokens: 70 }]);
    t.send('  Hello  ');
    await waitFor(() => expect(t.advisor().busy).toBe(false));

    expect(t.advisor().messages).toEqual([
      { id: expect.any(String), kind: 'user', text: 'Hello' },
      { id: expect.any(String), kind: 'assistant', text: 'First answer' },
    ]);
    expect(t.advisor().usage).toEqual({ inputTokens: 1000, outputTokens: 50 });
    expect(t.createTransport).toHaveBeenCalledTimes(1);

    t.send('And more');
    await waitFor(() => expect(t.advisor().busy).toBe(false));
    expect(t.requests[1].conversationId).toBe('conv-1');
    expect(t.advisor().usage).toEqual({ inputTokens: 2500, outputTokens: 120 });
    expect(t.createTransport).toHaveBeenCalledTimes(1);
  });

  it('accepts a ready transport object too', async () => {
    const t = setup([{ events: [say('ok')] }], { factory: false });
    t.send('Hi');
    await waitFor(() => expect(t.advisor().messages).toHaveLength(2));
  });

  it('ignores a second message while one is running, and empty ones', async () => {
    let release: () => void = () => undefined;
    const t = setup([
      async () => {
        await new Promise<void>((resolve) => (release = resolve));
        return { events: [say('Done')] };
      },
    ]);
    t.send('   ');
    expect(t.turn).not.toHaveBeenCalled();

    t.send('One');
    t.send('Two');
    await waitFor(() => expect(t.advisor().busy).toBe(true));
    t.send('Three');
    release();
    await waitFor(() => expect(t.advisor().busy).toBe(false));

    expect(t.turn).toHaveBeenCalledTimes(1);
    expect(t.requests[0].items).toEqual([{ kind: 'message', text: 'One' }]);
    expect(t.advisor().messages.filter((m) => m.kind === 'user')).toHaveLength(1);
  });

  it('refuses a message the function would refuse', async () => {
    const t = setup([]);
    t.send('x'.repeat(8_001));
    await waitFor(() => expect(t.advisor().messages).toHaveLength(1));
    expect(t.advisor().messages).toEqual([expect.objectContaining({ kind: 'notice', tone: 'error' })]);
    expect(t.turn).not.toHaveBeenCalled();
    expect(t.advisor().busy).toBe(false);
  });

  it('runs a tool for the agent and shows it as a collapsed trace', async () => {
    const t = setup([{ events: [say('Looking.'), fn('c1', 'get_scenario')] }, { events: [say('F64 it is.')] }]);
    t.send('What is the plan?');
    await waitFor(() => expect(t.advisor().busy).toBe(false));

    expect(kinds(t.advisor().messages)).toEqual(['user', 'assistant', 'trace', 'assistant']);
    const trace = t.advisor().messages[2];
    expect(trace).toMatchObject({ kind: 'trace', entry: { origin: 'app', name: 'get_scenario', status: 'done' } });
    const output = JSON.parse(t.requests[1].items[0].output ?? '');
    expect(output.capacity.currentSku).toBe('F64');
  });

  it('shows the skills the agent loads as trace rows', async () => {
    const t = setup([{ events: [{ kind: 'mcp_call', serverLabel: 'harness', name: 'skill', argsJson: '{"name":"fabric-ai-cu-forecast"}' }, say('Hi')] }]);
    t.send('Hello');
    await waitFor(() => expect(t.advisor().busy).toBe(false));
    expect(t.advisor().messages[1]).toMatchObject({ kind: 'trace', entry: { origin: 'harness', name: 'skill', status: 'done' } });
    expect(t.turn).toHaveBeenCalledTimes(1);
  });

  describe('proposing a change', () => {
    const patch = {
      title: 'Cheaper queries',
      rationale: 'The model is small.',
      evidenceLevel: 'L1',
      cost: { daxCuAverage: 3 },
    };

    it('applies it only after the admin says yes, and tells the agent', async () => {
      const t = setup([{ events: [fn('c1', 'propose_scenario_patch', patch)] }, { events: [say('Applied.')] }]);
      t.send('Use a cheaper query cost');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());

      expect(t.advisor().pending).toMatchObject({ kind: 'patch' });
      expect(t.advisor().busy).toBe(true);
      const card = t.advisor().messages.find((m) => m.kind === 'patch');
      expect(card).toMatchObject({
        kind: 'patch',
        card: { title: 'Cheaper queries', evidenceLevel: 'L1', status: 'pending', changes: ['Cost of a query: 7.76 → 3 CU-s'] },
      });
      expect(t.applied).toEqual([]);
      expect(t.turn).toHaveBeenCalledTimes(1);

      act(() => t.advisor().decide(pendingCard(t.advisor()).id, true));
      await waitFor(() => expect(t.advisor().busy).toBe(false));

      expect(t.applied).toHaveLength(1);
      expect(t.applied[0]).toMatchObject({ title: 'Cheaper queries', skuChanged: false });
      const profile = t.scenario().profiles[0];
      expect(profile.kind === 'parametric' && daxMean(profile.daxCuMedian, profile.daxCuP95)).toBeCloseTo(3, 4);
      expect(JSON.parse(t.requests[1].items[0].output ?? '')).toMatchObject({ decision: 'applied' });
      expect(t.advisor().messages.find((m) => m.kind === 'patch')).toMatchObject({ card: { status: 'accepted' } });
      expect(t.advisor().pending).toBeNull();

      // The level follows the plan the panel is given.
      t.syncScenario();
      expect(t.advisor().evidenceLevel).toBe('L1');
    });

    it('leaves the plan alone when the admin skips', async () => {
      const t = setup([{ events: [fn('c1', 'propose_scenario_patch', patch)] }, { events: [say('Understood.')] }]);
      t.send('Try it');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());
      act(() => t.advisor().decide(pendingCard(t.advisor()).id, false));
      await waitFor(() => expect(t.advisor().busy).toBe(false));

      expect(t.applied).toEqual([]);
      expect(JSON.parse(t.requests[1].items[0].output ?? '')).toEqual({ decision: 'rejected', detail: 'The admin did not apply this change.' });
      expect(t.advisor().messages.find((m) => m.kind === 'patch')).toMatchObject({ card: { status: 'declined' } });
    });

    it('answers a card only once', async () => {
      const t = setup([{ events: [fn('c1', 'propose_scenario_patch', patch)] }, { events: [say('ok')] }]);
      t.send('Try it');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());
      const id = pendingCard(t.advisor()).id;
      act(() => {
        t.advisor().decide(id, true);
        t.advisor().decide(id, false);
      });
      await waitFor(() => expect(t.advisor().busy).toBe(false));
      expect(t.applied).toHaveLength(1);
      expect(t.advisor().messages.find((m) => m.kind === 'patch')).toMatchObject({ card: { status: 'accepted' } });
    });

    it('tells the plan view that the capacity size changed', async () => {
      const resize = { ...patch, evidenceLevel: 'L0', cost: undefined, baseline: { currentSku: 'F128' } };
      const t = setup([{ events: [fn('c1', 'propose_scenario_patch', resize)] }, { events: [say('ok')] }]);
      t.send('Resize');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());
      act(() => t.advisor().decide(pendingCard(t.advisor()).id, true));
      await waitFor(() => expect(t.advisor().busy).toBe(false));
      expect(t.applied[0].skuChanged).toBe(true);
    });

    it('shows a proposal that changes nothing as a neutral "no change needed" card, without a failure in the trace, the cards or the answer to the agent', async () => {
      const same = { title: 'Same users', rationale: 'The plan already says 200.', evidenceLevel: 'L0', workload: { dailyActiveUsers: 200 } };
      const t = setup([{ events: [fn('c1', 'propose_scenario_patch', same)] }, { events: [say('The plan already has that.')] }]);
      t.send('Set 200 users');
      await waitFor(() => expect(t.advisor().busy).toBe(false));

      // Nothing waited for the admin, and nothing was applied.
      expect(t.advisor().pending).toBeNull();
      expect(t.applied).toEqual([]);
      const { messages } = t.advisor();
      expect(messages.find((m) => m.kind === 'patch')).toMatchObject({
        card: { title: 'Same users', rationale: 'The plan already says 200.', status: 'unchanged', changes: [] },
      });
      expect(messages.find((m) => m.kind === 'trace')).toMatchObject({ entry: { name: 'propose_scenario_patch', status: 'done' } });
      // No failed row, no failed card, no notice, anywhere in the list.
      expect(messages.filter((m) => (m.kind === 'trace' && m.entry.status === 'failed') || (m.kind === 'patch' && m.card.status === 'failed') || m.kind === 'notice')).toEqual([]);
      expect(JSON.parse(t.requests[1].items[0].output ?? '')).toMatchObject({ decision: 'unchanged' });
    });
  });

  it('shows the profile and the outline of an inspected model and the capacity load that was read', async () => {
    const t = setup([
      { events: [fn('c1', 'get_capacity_baseline', { capacityName: 'Prod' }), fn('c2', 'inspect_semantic_model', { artifactId: STUB_MODEL_ID })] },
      { events: [say('Read both.')] },
    ]);
    t.send('Profile it');
    await waitFor(() => expect(t.advisor().busy).toBe(false));

    expect(t.advisor().lastBaselineInfo).toMatchObject({ capacityName: 'Prod', currentSku: 'F64' });
    expect(t.advisor().modelProfile).toMatchObject({ modelName: 'Sales model' });
    expect(t.advisor().modelOutline?.tables.map((table) => table.name)).toEqual(['Sales', 'Product', 'Date']);
    const card = t.advisor().messages.find((m) => m.kind === 'model-profile');
    expect(card).toMatchObject({ kind: 'model-profile', profile: { modelName: 'Sales model' }, outline: { modelName: 'Sales model' } });

    act(() => t.advisor().newConversation());
    expect(t.advisor().lastBaselineInfo).toBeNull();
    expect(t.advisor().modelProfile).toBeNull();
    expect(t.advisor().modelOutline).toBeNull();
  });

  describe('probe plans', () => {
    const request = {
      modelArtifactId: STUB_MODEL_ID,
      modelName: 'Sales model',
      repeats: 2,
      patterns: [
        { id: 'p1', tier: 'aggregate', description: 'Total', dax: 'EVALUATE ROW("Total", [Total Sales])', weight: 0.5 },
        { id: 'p2', tier: 'slice', description: 'By month', dax: 'EVALUATE SUMMARIZECOLUMNS(\'Date\'[Month], "S", [Total Sales])', weight: 0.5 },
      ],
    };

    /** A probe run the test steps through by hand. */
    function manualRun() {
      const control = {
        hooks: null as ProbeRunHooks | null,
        plan: null as ProbePlanView | null,
        finish: noopFinish as (summary?: ProbeRunSummary) => void,
      };
      const partial = (executed: number): ProbeRunSummary => ({
        executions: Array.from({ length: executed }, () => ({
          patternId: 'p1',
          tier: 'aggregate' as const,
          startedAt: '2026-11-13T10:00:00.000Z',
          endedAt: '2026-11-13T10:00:01.000Z',
          ok: true,
        })),
        executed,
        failed: 0,
        skipped: 4 - executed,
        errors: [],
        startedAt: '2026-11-13T10:00:00.000Z',
        endedAt: '2026-11-13T10:00:05.000Z',
      });
      const service: AdvisorServices['runProbePlan'] = (plan, hooks) =>
        new Promise<ProbeRunSummary>((resolve) => {
          control.hooks = hooks;
          control.plan = plan;
          control.finish = (summary) => resolve(summary ?? partial(4));
          hooks.signal.addEventListener('abort', () => resolve(partial(2)), { once: true });
        });
      return { control, service, partial };
    }

    it('runs the queries after the admin approves, with progress on the card, and tells the agent', async () => {
      const run = manualRun();
      const t = setup(
        [{ events: [fn('c1', 'plan_probes', request)] }, { events: [say('Measured.')] }],
        { services: { runProbePlan: run.service } }
      );
      t.send('Measure it');
      await waitFor(() => expect(t.advisor().pending).toMatchObject({ kind: 'probe-plan' }));
      expect(probeCard(t.advisor())).toMatchObject({ status: 'pending' });
      expect(probeCard(t.advisor()).run).toBeUndefined();

      act(() => t.advisor().decide(pendingCard(t.advisor()).id, true));
      await waitFor(() => expect(run.control.hooks).not.toBeNull());
      expect(t.advisor().pending).toBeNull();
      expect(t.advisor().busy).toBe(true);
      expect(probeCard(t.advisor())).toMatchObject({ status: 'accepted', run: { done: 0, total: 4, stopRequested: false, summary: null } });

      act(() => run.control.hooks?.onProgress({ done: 2, total: 4, label: 'By month' }));
      expect(probeCard(t.advisor()).run).toMatchObject({ done: 2, total: 4, label: 'By month' });
      expect(t.advisor().activity).toBe('Running probe queries (2 of 4)…');

      await act(async () => run.control.finish());
      await waitFor(() => expect(t.advisor().busy).toBe(false));

      expect(probeCard(t.advisor()).run).toMatchObject({ done: 4, total: 4, summary: { executed: 4, failed: 0, skipped: 0 } });
      expect(JSON.parse(t.requests[1].items[0].output ?? '')).toMatchObject({ approved: true, executed: 4, skipped: 0 });
    });

    it('stops only the probe run when the admin stops it on the card, and tells the agent what ran', async () => {
      const run = manualRun();
      const t = setup(
        [{ events: [fn('c1', 'plan_probes', request)] }, { events: [say('Partial.')] }],
        { services: { runProbePlan: run.service } }
      );
      t.send('Measure it');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());
      act(() => t.advisor().decide(pendingCard(t.advisor()).id, true));
      await waitFor(() => expect(run.control.hooks).not.toBeNull());

      act(() => t.advisor().stopProbeRun(t.advisor().messages.find((m) => m.kind === 'probe-plan')?.id ?? ''));
      expect(run.control.hooks?.signal.aborted).toBe(true);
      await waitFor(() => expect(t.advisor().busy).toBe(false));

      expect(probeCard(t.advisor()).run).toMatchObject({ stopRequested: true, summary: { executed: 2, skipped: 2 } });
      expect(JSON.parse(t.requests[1].items[0].output ?? '')).toMatchObject({
        approved: true,
        executed: 2,
        skipped: 2,
        detail: expect.stringMatching(/stopped the run early/),
      });
      expect(t.advisor().messages.at(-1)).toMatchObject({ kind: 'assistant', text: 'Partial.' });
    });

    it('stops the run when the whole message is stopped, and keeps what it did on the card', async () => {
      const run = manualRun();
      const t = setup([{ events: [fn('c1', 'plan_probes', request)] }, { events: [say('never')] }], { services: { runProbePlan: run.service } });
      t.send('Measure it');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());
      act(() => t.advisor().decide(pendingCard(t.advisor()).id, true));
      await waitFor(() => expect(run.control.hooks).not.toBeNull());

      act(() => t.advisor().stop());
      expect(run.control.hooks?.signal.aborted).toBe(true);
      expect(t.advisor().busy).toBe(false);
      await waitFor(() => expect(probeCard(t.advisor()).run?.summary).not.toBeNull());
      expect(probeCard(t.advisor()).run?.summary).toMatchObject({ executed: 2, skipped: 2 });
      expect(t.turn).toHaveBeenCalledTimes(1);
    });

    it('declining runs nothing', async () => {
      const run = manualRun();
      const t = setup([{ events: [fn('c1', 'plan_probes', request)] }, { events: [say('Ok.')] }], { services: { runProbePlan: run.service } });
      t.send('Measure it');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());
      act(() => t.advisor().decide(pendingCard(t.advisor()).id, false));
      await waitFor(() => expect(t.advisor().busy).toBe(false));

      expect(run.control.hooks).toBeNull();
      expect(probeCard(t.advisor())).toMatchObject({ status: 'declined' });
      expect(probeCard(t.advisor()).run).toBeUndefined();
      expect(JSON.parse(t.requests[1].items[0].output ?? '')).toMatchObject({ approved: false, approvedExecutions: 0, executed: 0 });
    });

    it('lets the agent read the costs of the run afterwards', async () => {
      const t = setup([
        { events: [fn('c1', 'plan_probes', request)] },
        { events: [fn('c2', 'read_probe_costs', { planId: 'plan-2x2' })] },
        { events: [say('Median 2.5 CU s.')] },
      ]);
      t.send('Measure it');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());
      act(() => t.advisor().decide(pendingCard(t.advisor()).id, true));
      await waitFor(() => expect(t.advisor().busy).toBe(false));

      expect(JSON.parse(t.requests[2].items[0].output ?? '')).toMatchObject({ ok: true, planId: 'plan-2x2', mixtureMeanCuSeconds: 4, mixtureMedianCuSeconds: 2.5 });
      expect(kinds(t.advisor().messages)).toContain('probe-costs');
    });

    describe('what the test queries measured, outside the chat', () => {
      const pending: ProbeCostResult = { ok: false, code: 'pending-refresh', message: 'No Capacity Metrics rows for the probe hour yet.', remedy: 'Wait 15 to 60 minutes.' };
      const runAll = async (t: ReturnType<typeof setup>) => {
        t.send('Measure it');
        await waitFor(() => expect(t.advisor().pending).not.toBeNull());
        act(() => t.advisor().decide(pendingCard(t.advisor()).id, true));
        await waitFor(() => expect(t.advisor().busy).toBe(false));
      };
      const setupRun = (services: Partial<AdvisorServices> = {}, scenario?: Scenario) =>
        setup([{ events: [fn('c1', 'plan_probes', request)] }, { events: [say('Ran.')] }], { services, scenario });

      it('follows the run from the first query to waiting for the metrics', async () => {
        const run = manualRun();
        const t = setup([{ events: [fn('c1', 'plan_probes', request)] }, { events: [say('Ran.')] }], { services: { runProbePlan: run.service } });
        expect(t.advisor().probe).toBeNull();

        t.send('Measure it');
        await waitFor(() => expect(t.advisor().pending).not.toBeNull());
        expect(t.advisor().probe).toBeNull();

        act(() => t.advisor().decide(pendingCard(t.advisor()).id, true));
        await waitFor(() => expect(run.control.hooks).not.toBeNull());
        expect(t.advisor().probe).toMatchObject({ phase: 'running', modelName: 'Sales model', ran: 0, planned: 4, finishedAt: null, costs: null });

        act(() => run.control.hooks?.onProgress({ done: 3, total: 4, label: 'By month' }));
        expect(t.advisor().probe).toMatchObject({ phase: 'running', ran: 3, planned: 4 });

        await act(async () => run.control.finish());
        await waitFor(() => expect(t.advisor().busy).toBe(false));
        expect(t.advisor().probe).toMatchObject({
          phase: 'waiting',
          ran: 4,
          planned: 4,
          finishedAt: '2026-11-13T10:00:05.000Z',
          checkedAt: null,
          reading: false,
          issue: null,
          costs: null,
        });
        expect(t.advisor().probe?.messageId).toBe(t.advisor().messages.find((m) => m.kind === 'probe-plan')?.id);
      });

      it('says when nothing could run, and has nothing to check', async () => {
        const readProbeCosts = vi.fn(async (): Promise<never> => {
          throw new Error('must not be asked');
        });
        const failed: ProbeRunSummary = { executions: [], executed: 0, failed: 4, skipped: 0, errors: ['Query 1 failed: no access.'], startedAt: null, endedAt: null };
        const t = setupRun({ runProbePlan: async () => failed, readProbeCosts });
        await runAll(t);
        expect(t.advisor().probe).toMatchObject({ phase: 'not-run', issue: { text: 'Query 1 failed: no access.', pending: false } });
        await act(async () => t.advisor().checkProbeCosts());
        expect(readProbeCosts).not.toHaveBeenCalled();
      });

      it('checks the metrics without the advisor, and says when they have nothing yet', async () => {
        const readProbeCosts = vi.fn(async () => pending);
        const t = setupRun({ readProbeCosts });
        await runAll(t);
        const before = t.turn.mock.calls.length;

        await act(async () => t.advisor().checkProbeCosts());
        expect(readProbeCosts).toHaveBeenCalledTimes(1);
        expect(t.turn.mock.calls.length).toBe(before);
        expect(t.advisor().probe).toMatchObject({
          phase: 'waiting',
          reading: false,
          checkedAt: expect.any(String),
          issue: { text: 'No Capacity Metrics rows for the probe hour yet.', pending: true },
        });
        expect(kinds(t.advisor().messages)).not.toContain('probe-costs');
      });

      it('shows the cost in the chat and in the status once the metrics have it', async () => {
        const readProbeCosts = vi.fn().mockResolvedValueOnce(pending).mockImplementation(createStubServices().readProbeCosts);
        const t = setupRun({ readProbeCosts });
        await runAll(t);

        await act(async () => t.advisor().checkProbeCosts());
        await act(async () => t.advisor().checkProbeCosts());
        expect(t.advisor().probe).toMatchObject({
          phase: 'ready',
          issue: null,
          costs: { planId: 'plan-2x2', modelName: 'Sales model', averageCuSeconds: 4, medianCuSeconds: 2.5, p95CuSeconds: 14, queries: 4 },
        });
        expect(t.advisor().messages.filter((m) => m.kind === 'probe-costs')).toHaveLength(1);
      });

      it('shows a reading that waiting will not fix, with what to do about it, and can be tried again', async () => {
        const readProbeCosts = vi
          .fn()
          .mockResolvedValueOnce({ ok: false, code: 'unavailable', message: 'The Capacity Metrics model cannot be read.', remedy: 'Sign in again to its data source.' })
          .mockRejectedValueOnce(new Error('network down'));
        const t = setupRun({ readProbeCosts });
        await runAll(t);

        await act(async () => t.advisor().checkProbeCosts());
        expect(t.advisor().probe?.issue).toEqual({ text: 'The Capacity Metrics model cannot be read. Sign in again to its data source.', pending: false });
        await act(async () => t.advisor().checkProbeCosts());
        expect(t.advisor().probe?.issue).toEqual({ text: 'The probe costs could not be read.', pending: false });
        expect(t.advisor().probe?.phase).toBe('waiting');
      });

      it('does not start a second reading while one is running', async () => {
        let release: (result: ProbeCostResult) => void = () => undefined;
        const readProbeCosts = vi.fn(() => new Promise<ProbeCostResult>((resolve) => (release = resolve)));
        const t = setupRun({ readProbeCosts });
        await runAll(t);

        let first: Promise<void> = Promise.resolve();
        act(() => {
          first = t.advisor().checkProbeCosts();
        });
        expect(t.advisor().probe?.reading).toBe(true);
        await act(async () => t.advisor().checkProbeCosts());
        expect(readProbeCosts).toHaveBeenCalledTimes(1);

        await act(async () => {
          release(pending);
          await first;
        });
        expect(t.advisor().probe?.reading).toBe(false);
      });

      it('takes what the advisor read too, so the status does not wait for a click', async () => {
        const t = setup([
          { events: [fn('c1', 'plan_probes', request)] },
          { events: [fn('c2', 'read_probe_costs', { planId: 'plan-2x2' })] },
          { events: [say('Average 4 CU-s.')] },
        ]);
        await runAll(t);
        expect(t.advisor().probe).toMatchObject({ phase: 'ready', costs: { averageCuSeconds: 4, queries: 4 } });
      });

      it('keeps the measured cost when the conversation starts over', async () => {
        const t = setupRun();
        await runAll(t);
        await act(async () => t.advisor().checkProbeCosts());
        act(() => t.advisor().newConversation());
        expect(t.advisor().messages).toEqual([]);
        expect(t.advisor().probe).toMatchObject({ phase: 'ready', costs: { averageCuSeconds: 4 } });
      });

      describe('when the app is connected to the Capacity Events accelerator', () => {
        const stubCosts = createStubServices().readProbeCosts;
        const eventsPending: ProbeCostResult = {
          ok: false,
          code: 'pending-refresh',
          message: '1 of 4 probe queries show in the capacity events so far.',
          remedy: 'The app asks again by itself.',
          source: 'events',
        };
        const fromEvents: AdvisorServices['readProbeCosts'] = async (plan, run) => ({ ...(await stubCosts(plan, run)), source: 'events' }) as ProbeCostResult;

        beforeEach(() => {
          // The timers that read the cost again are real timers of the page: time moves as it does there, and the test jumps ahead.
          vi.useFakeTimers({ shouldAdvanceTime: true });
          forgetEventsConnection();
        });
        afterEach(() => {
          vi.useRealTimers();
          vi.mocked(fetchEventsConnection).mockReset();
          forgetEventsConnection();
        });

        const runConnected = async (services: Partial<AdvisorServices>) => {
          vi.mocked(fetchEventsConnection).mockResolvedValue({ kind: 'connected', database: 'Capacity Utilization' });
          const t = setupRun(services);
          await act(async () => {
            await getEventsConnection();
          });
          await runAll(t);
          return t;
        };
        const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

        it('waits for the capacity events, reads the cost by itself at 25 s and again later, and stops once it is in', async () => {
          const readProbeCosts = vi.fn().mockResolvedValueOnce(eventsPending).mockImplementation(fromEvents);
          const t = await runConnected({ readProbeCosts });
          // The app is reading by itself from the moment the run ends: the screen offers no button for it.
          expect(t.advisor().probe).toMatchObject({ phase: 'waiting', via: 'events', checkedAt: null, reading: true });
          expect(readProbeCosts).not.toHaveBeenCalled();

          await wait(25_000);
          expect(readProbeCosts).toHaveBeenCalledTimes(1);
          expect(t.advisor().probe).toMatchObject({ phase: 'waiting', via: 'events', reading: true, issue: { text: eventsPending.message, pending: true } });

          await wait(35_000);
          expect(readProbeCosts).toHaveBeenCalledTimes(2);
          expect(t.advisor().probe).toMatchObject({ phase: 'ready', via: 'events', reading: false, issue: null, costs: { averageCuSeconds: 4, source: 'events' } });
          expect(t.advisor().messages.filter((m) => m.kind === 'probe-costs')).toHaveLength(1);

          // The cost is in: the later moments do not read it again.
          await wait(200_000);
          expect(readProbeCosts).toHaveBeenCalledTimes(2);
        });

        it('keeps reading by itself until the last of its reads, then leaves the next one to the admin', async () => {
          const readProbeCosts = vi.fn(async (): Promise<ProbeCostResult> => eventsPending);
          const t = await runConnected({ readProbeCosts });

          await wait(25_000);
          await wait(35_000);
          await wait(60_000);
          expect(readProbeCosts).toHaveBeenCalledTimes(3);
          expect(t.advisor().probe).toMatchObject({ phase: 'waiting', reading: true });

          // The fourth and last read is at 3 minutes: after it, nothing is being read, and the plan has not changed.
          await wait(60_000);
          expect(readProbeCosts).toHaveBeenCalledTimes(4);
          expect(t.advisor().probe).toMatchObject({ phase: 'waiting', reading: false, issue: { pending: true } });
          await wait(300_000);
          expect(readProbeCosts).toHaveBeenCalledTimes(4);

          await act(async () => t.advisor().checkProbeCosts());
          expect(readProbeCosts).toHaveBeenCalledTimes(5);
        });

        it('stops asking by itself when a read says that waiting will not bring the cost', async () => {
          const readProbeCosts = vi.fn(
            async (): Promise<ProbeCostResult> => ({ ok: false, code: 'inconclusive', message: 'The accelerator holds no operation of this model for the minutes the probes ran.', remedy: 'Check that it was collecting.', source: 'events' })
          );
          const t = await runConnected({ readProbeCosts });

          await wait(25_000);
          expect(t.advisor().probe?.issue).toEqual({ text: 'The accelerator holds no operation of this model for the minutes the probes ran. Check that it was collecting.', pending: false });
          expect(t.advisor().probe?.reading).toBe(false);
          await wait(200_000);
          expect(readProbeCosts).toHaveBeenCalledTimes(1);
          // The admin can still ask again.
          await act(async () => t.advisor().checkProbeCosts());
          expect(readProbeCosts).toHaveBeenCalledTimes(2);
        });

        it('follows what the read says it came from: the Capacity Metrics app when the events could not be read', async () => {
          const readProbeCosts = vi.fn(async (): Promise<ProbeCostResult> => ({ ...pending, source: 'capacity-metrics' }));
          const t = await runConnected({ readProbeCosts });
          expect(t.advisor().probe?.via).toBe('events');

          await wait(25_000);
          expect(t.advisor().probe).toMatchObject({ via: 'capacity-metrics', issue: { pending: true } });
        });

        it('does not stack the timers of an earlier run on those of a new one', async () => {
          vi.mocked(fetchEventsConnection).mockResolvedValue({ kind: 'connected', database: 'Capacity Utilization' });
          const readProbeCosts = vi.fn(async (): Promise<ProbeCostResult> => eventsPending);
          const t = setup(
            [{ events: [fn('c1', 'plan_probes', request)] }, { events: [say('Ran.')] }, { events: [fn('c2', 'plan_probes', request)] }, { events: [say('Ran again.')] }],
            { services: { readProbeCosts } }
          );
          await act(async () => {
            await getEventsConnection();
          });
          await runAll(t);
          await wait(10_000);
          await runAll(t);

          // Only the latest run asks: the 25 s moment of the first run, 15 s from here, was cancelled.
          await wait(25_000);
          expect(readProbeCosts).toHaveBeenCalledTimes(1);
        });
      });

      it('does not read the cost by itself when the app is not connected to the accelerator: the Capacity Metrics app lags 15 to 60 minutes', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const readProbeCosts = vi.fn(async () => pending);
          const t = setupRun({ readProbeCosts });
          await runAll(t);
          expect(t.advisor().probe).toMatchObject({ phase: 'waiting', via: 'capacity-metrics' });
          await act(async () => void (await vi.advanceTimersByTimeAsync(300_000)));
          expect(readProbeCosts).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      describe('using the measured average in the plan', () => {
        const readyCosts = async (t: ReturnType<typeof setup>) => {
          await runAll(t);
          await act(async () => t.advisor().checkProbeCosts());
          return t.advisor().probe?.costs as NonNullable<AdvisorApi['probe']>['costs'] & object;
        };

        it('gives the only workload the average as measured evidence, and says the admin chose it', async () => {
          const t = setupRun();
          const costs = await readyCosts(t);
          expect(t.advisor().holdsProbeCosts(costs)).toBe(false);

          let outcome: ReturnType<AdvisorApi['applyProbeCosts']> | null = null;
          act(() => {
            outcome = t.advisor().applyProbeCosts(costs);
          });
          expect(outcome).toEqual({ ok: true, message: 'Cost of a query: 7.76 → 4 CU-s' });
          expect(t.applied).toEqual([{ scenario: expect.anything(), title: 'Use the cost measured on Sales model', skuChanged: false, by: 'admin' }]);
          const profile = t.scenario().profiles[0];
          expect(profile.kind === 'parametric' && daxMean(profile.daxCuMedian, profile.daxCuP95)).toBeCloseTo(4, 4);

          t.syncScenario();
          expect(t.advisor().evidenceLevel).toBe('L2');
          expect(t.advisor().holdsProbeCosts(costs)).toBe(true);
        });

        it('gives the workload of the model its cost, and leaves the others alone', async () => {
          const base = defaultScenario();
          const planned = withModelWorkloads(base, [{ id: STUB_MODEL_ID, name: 'Sales model' }, { id: 'ffffffff-0000-0000-0000-000000000001', name: 'Finance model' }], costedProfile());
          const t = setupRun({}, planned);
          const costs = await readyCosts(t);
          const others = planned.profiles.filter((p) => !p.id.endsWith(STUB_MODEL_ID));

          act(() => void t.advisor().applyProbeCosts(costs));
          const sales = t.scenario().profiles.find((p) => p.id.endsWith(STUB_MODEL_ID));
          expect(sales?.kind === 'parametric' && daxMean(sales.daxCuMedian, sales.daxCuP95)).toBeCloseTo(4, 4);
          for (const other of others) expect(t.scenario().profiles).toContain(other);
          expect(t.applied[0].title).toBe('Use the cost measured on Sales model');
        });

        it('says to choose the model first when the plan has several workloads and none is its own', async () => {
          const base = defaultScenario();
          const two = { ...base, workloads: [...base.workloads, { ...base.workloads[0], id: 'second', name: 'Second' }] };
          const t = setupRun({}, two);
          const costs = await readyCosts(t);

          let outcome: ReturnType<AdvisorApi['applyProbeCosts']> | null = null;
          act(() => {
            outcome = t.advisor().applyProbeCosts(costs);
          });
          expect(outcome).toEqual({ ok: false, message: 'Choose Sales model in step 1, so the plan has a place for its cost.' });
          expect(t.applied).toEqual([]);
        });

        it('says so when the plan uses the average already', async () => {
          const t = setupRun();
          const costs = await readyCosts(t);
          act(() => void t.advisor().applyProbeCosts(costs));
          t.syncScenario();

          let outcome: ReturnType<AdvisorApi['applyProbeCosts']> | null = null;
          act(() => {
            outcome = t.advisor().applyProbeCosts(costs);
          });
          expect(outcome).toEqual({ ok: true, message: 'The plan already uses this cost.' });
          expect(t.applied).toHaveLength(1);
        });

        it('leaves the plan and its evidence alone when the plan holds the average only to the precision it shows, a hair apart: the weaker label is the safe one', async () => {
          const base = defaultScenario();
          const hairApart = { ...base, profiles: base.profiles.map((p) => (p.kind === 'parametric' ? { ...p, ...daxFromMean(4.004) } : p)) };
          const t = setupRun({}, hairApart);
          const costs = await readyCosts(t);
          expect(t.advisor().holdsProbeCosts(costs)).toBe(false);

          let outcome: ReturnType<AdvisorApi['applyProbeCosts']> | null = null;
          act(() => {
            outcome = t.advisor().applyProbeCosts(costs);
          });
          expect(outcome).toEqual({ ok: true, message: 'The plan already uses this cost.' });
          expect(t.applied).toEqual([]);
          t.syncScenario();
          // No change was made, so nothing claims a measurement: the evidence would otherwise be scored without the quality of the measurement.
          expect(t.advisor().evidenceLevel).toBe('L0');
        });
      });
    });
  });

  describe('stopping', () => {
    it('cancels a card that is waiting and starts a new conversation next time', async () => {
      const t = setup([
        { events: [fn('c1', 'propose_scenario_patch', { title: 'T', rationale: 'R', evidenceLevel: 'L0', policy: { ceilingPct: 70 } })] },
        { events: [say('Fresh start.')] },
      ]);
      t.send('Change it');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());

      act(() => t.advisor().stop());
      expect(t.advisor().busy).toBe(false);
      expect(t.advisor().pending).toBeNull();
      expect(t.advisor().messages.find((m) => m.kind === 'patch')).toMatchObject({ card: { status: 'cancelled' } });
      expect(t.advisor().messages.at(-1)).toMatchObject({ kind: 'notice', text: expect.stringMatching(/Stopped\. Your next message starts a new conversation/) });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(t.applied).toEqual([]);
      expect(t.turn).toHaveBeenCalledTimes(1);

      t.send('Again');
      await waitFor(() => expect(t.advisor().busy).toBe(false));
      expect(t.requests[1].conversationId).toBeUndefined();
      expect(t.advisor().messages.some((m) => m.kind === 'notice' && /Started a new conversation/.test(m.text))).toBe(true);
      expect(t.advisor().messages.at(-1)).toMatchObject({ kind: 'assistant', text: 'Fresh start.' });
    });

    it('drops the answer that arrives after Stop', async () => {
      let release: () => void = () => undefined;
      const t = setup([
        async () => {
          await new Promise<void>((resolve) => (release = resolve));
          return { events: [say('Too late'), fn('c1', 'get_scenario')] };
        },
      ]);
      t.send('Slow question');
      await waitFor(() => expect(t.advisor().busy).toBe(true));
      act(() => t.advisor().stop());
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(t.advisor().busy).toBe(false);
      expect(t.advisor().messages.some((m) => m.kind === 'assistant' || m.kind === 'trace')).toBe(false);
      expect(t.turn).toHaveBeenCalledTimes(1);
    });

    it('does nothing when idle', () => {
      const t = setup([]);
      act(() => t.advisor().stop());
      expect(t.advisor().messages).toEqual([]);
    });
  });

  describe('new conversation', () => {
    it('clears the chat and treats a waiting card as skipped', async () => {
      const t = setup([
        { events: [say('One.'), fn('c1', 'propose_scenario_patch', { title: 'T', rationale: 'R', evidenceLevel: 'L0', policy: { ceilingPct: 70 } })] },
        { events: [say('Hello again.')] },
      ]);
      t.send('First');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());

      act(() => t.advisor().newConversation());
      expect(t.advisor().messages).toEqual([]);
      expect(t.advisor().pending).toBeNull();
      expect(t.advisor().busy).toBe(false);
      expect(t.advisor().usage).toEqual({ inputTokens: 0, outputTokens: 0 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(t.applied).toEqual([]);

      t.send('Second');
      await waitFor(() => expect(t.advisor().busy).toBe(false));
      expect(t.requests[1].conversationId).toBeUndefined();
      expect(kinds(t.advisor().messages)).toEqual(['user', 'assistant']);
    });
  });

  describe('a conversation that got stuck', () => {
    it('starts a new one by itself, says so, and answers the same question', async () => {
      const t = setup([
        { events: [say('Checking.'), fn('c1', 'get_scenario')] },
        { status: 'failed', errorCode: 'timeout', errorMessage: 'The advisor took too long to answer.' },
        { conversationId: 'conv-2', events: [say('F64 is enough.')] },
        { events: [say('Sure.')] },
      ]);
      t.send('How much capacity do I need?');
      await waitFor(() => expect(t.advisor().busy).toBe(false));

      expect(t.requests[2].conversationId).toBeUndefined();
      expect(t.requests[2].items[0].text).toMatch(/^How much capacity do I need\?\n\n\(The app started a new conversation/);
      expect(t.advisor().messages.filter((m) => m.kind === 'user')).toHaveLength(1);
      expect(t.advisor().messages.find((m) => m.kind === 'notice')).toMatchObject({ tone: 'warning', text: RESTART_NOTICE });
      expect(t.advisor().messages.at(-1)).toMatchObject({ kind: 'assistant', text: 'F64 is enough.' });

      // It lives on in the new conversation without another restart notice.
      t.send('Thanks');
      await waitFor(() => expect(t.advisor().busy).toBe(false));
      expect(t.requests[3].conversationId).toBe('conv-2');
      expect(t.advisor().messages.filter((m) => m.kind === 'notice')).toHaveLength(1);
    });

    it('says the approved changes are kept when one was applied before it got stuck', async () => {
      const t = setup([
        { events: [fn('c1', 'propose_scenario_patch', { title: 'T', rationale: 'R', evidenceLevel: 'L0', policy: { ceilingPct: 70 } })] },
        { status: 'failed', errorCode: 'upstream_error', errorMessage: 'The advisor service returned an error (500). Try again.' },
        { events: [say('Back.')] },
      ]);
      t.send('Change the ceiling');
      await waitFor(() => expect(t.advisor().pending).not.toBeNull());
      act(() => t.advisor().decide(pendingCard(t.advisor()).id, true));
      await waitFor(() => expect(t.advisor().busy).toBe(false));

      expect(t.scenario().policy.ceilingPct).toBe(70);
      expect(t.advisor().messages.find((m) => m.kind === 'notice')).toMatchObject({ text: RESTART_NOTICE_KEPT });
      expect(t.requests[2].items[0].text).toMatch(/call get_scenario first\.\)$/);
    });

    it('gives up after one restart and starts a new conversation next time', async () => {
      const t = setup([
        { status: 'failed', errorCode: 'timeout', errorMessage: 'The advisor took too long.' },
        { status: 'failed', errorCode: 'timeout', errorMessage: 'The advisor took too long.' },
        { events: [say('Fine.')] },
      ]);
      t.send('Hello');
      await waitFor(() => expect(t.advisor().busy).toBe(false));
      expect(t.turn).toHaveBeenCalledTimes(2);
      expect(t.advisor().messages.filter((m) => m.kind === 'notice').map((m) => m.kind === 'notice' && m.tone)).toEqual(['warning', 'error']);
    });
  });

  it('starts a new conversation after a failed round and says so', async () => {
    const t = setup([
      { events: [say('Start.'), fn('c1', 'get_scenario')] },
      { status: 'failed', errorCode: 'bad_gateway', errorMessage: 'The advisor service returned an error (502). Try again.' },
      { events: [say('Back.')] },
    ]);
    t.send('First');
    await waitFor(() => expect(t.advisor().busy).toBe(false));
    expect(t.advisor().messages.at(-1)).toMatchObject({ kind: 'notice', tone: 'error' });

    t.send('Second');
    await waitFor(() => expect(t.advisor().busy).toBe(false));
    expect(t.requests[2].conversationId).toBeUndefined();
    expect(t.advisor().messages.some((m) => m.kind === 'notice' && /Started a new conversation/.test(m.text))).toBe(true);
  });

  it('keeps the conversation when the first round was refused before the agent saw it', async () => {
    const t = setup([{ status: 'failed', errorCode: 'rate_limited', errorMessage: 'The model is busy. Wait a few seconds and try again.' }, { events: [say('Ok.')] }]);
    t.send('First');
    await waitFor(() => expect(t.advisor().busy).toBe(false));
    t.send('Second');
    await waitFor(() => expect(t.advisor().busy).toBe(false));
    expect(t.advisor().messages.some((m) => m.kind === 'notice' && /Started a new conversation/.test(m.text))).toBe(false);
  });

  it('shows no raw error when the transport throws', async () => {
    const t = setup([]);
    t.send('Hello');
    await waitFor(() => expect(t.advisor().busy).toBe(false));
    const notice = t.advisor().messages.at(-1);
    expect(notice).toMatchObject({ kind: 'notice', tone: 'error' });
    expect(JSON.stringify(notice)).not.toMatch(/No more scripted rounds/);
  });

  it('does not update state or apply anything after it was unmounted', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = setup([{ events: [fn('c1', 'propose_scenario_patch', { title: 'T', rationale: 'R', evidenceLevel: 'L0', policy: { ceilingPct: 70 } })] }, { events: [say('never')] }]);
    t.send('Change it');
    await waitFor(() => expect(t.advisor().pending).not.toBeNull());

    t.unmount();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.applied).toEqual([]);
    expect(t.turn).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('reports the load as read once the advisor applied it, and manual after a hand edit', async () => {
    const t = setup([
      { events: [fn('c1', 'get_capacity_baseline', {})] },
      { events: [fn('c2', 'propose_scenario_patch', { title: 'Use real load', rationale: 'Read from the capacity.', evidenceLevel: 'L0', baseline: { useImportedLoad: true } })] },
      { events: [say('Applied.')] },
    ]);
    t.send('Read my load');
    await waitFor(() => expect(t.advisor().pending).not.toBeNull());
    act(() => t.advisor().decide(pendingCard(t.advisor()).id, true));
    await waitFor(() => expect(t.advisor().busy).toBe(false));
    t.syncScenario();
    expect(t.advisor().loadSource).toEqual({ source: 'capacity-metrics', stale: false });

    const edited = t.scenario();
    t.rerender({ scenario: { ...edited, baseline: { ...edited.baseline, currentSku: 'F8' } } });
    expect(t.advisor().loadSource).toEqual({ source: 'manual', stale: false });
  });

  it('reports a load the admin imported from Fabric by hand, until the plan no longer has it', () => {
    const t = setup([]);
    const { baseline } = t.scenario();
    const imported = { ...baseline, currentSku: 'F8', preset: 'custom' as const, hourlyPct: baseline.hourlyPct.map((v) => v / 2) };

    act(() => t.advisor().noteImportedLoad(imported, { source: 'fuam', stale: true }));
    t.rerender({ scenario: { ...t.scenario(), baseline: imported } });
    expect(t.advisor().loadSource).toEqual({ source: 'fuam', stale: true });

    t.rerender({ scenario: { ...t.scenario(), baseline: { ...imported, hourlyPct: imported.hourlyPct.map((v) => v + 1) } } });
    expect(t.advisor().loadSource).toEqual({ source: 'manual', stale: false });
  });
});
