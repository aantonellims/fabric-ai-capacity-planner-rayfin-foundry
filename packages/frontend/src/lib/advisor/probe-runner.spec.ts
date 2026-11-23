import { describe, expect, it, vi } from 'vitest';

import type { ProbePatternSchema } from './contracts';
import type { z } from 'zod';

import type { FabricIqCall, FabricIqOutcome } from './fabric-iq/caller';
import { FIXTURES } from './fabric-iq/fixtures';
import { summaryText } from './fabric-iq/fixtures/synthetic';
import { ProbeGate, buildProbePlan, type GateDecision, type ProbePlan } from './probes';
import { runProbePlan, type ProbeProgress, type ProbeRunGate, type ProbeRunSummary } from './probe-runner';

type Pattern = z.infer<typeof ProbePatternSchema>;

const ARTIFACT = 'aaaaaaaa-0000-4000-8000-000000000001';

// Equal weights: every pattern runs `repeats` times, which most tests below rely on.
const PATTERNS: Pattern[] = [
  { id: 'agg', tier: 'aggregate', description: 'Total sales', dax: 'EVALUATE ROW("total", [Total Sales])', weight: 1 },
  {
    id: 'slice',
    tier: 'slice',
    description: 'Sales by category',
    dax: "EVALUATE TOPN(10, SUMMARIZECOLUMNS('Product'[Category], \"total\", [Total Sales]), [total], DESC)",
    weight: 1,
  },
  {
    id: 'time',
    tier: 'time-intelligence',
    description: 'Sales by month, year over year',
    dax: "EVALUATE TOPN(12, SUMMARIZECOLUMNS('Date'[Month], \"total\", CALCULATE([Total Sales], SAMEPERIODLASTYEAR('Date'[Date]))), 'Date'[Month])",
    weight: 1,
  },
];

function planOf(repeats = 2, patterns: Pattern[] = PATTERNS): ProbePlan {
  const built = buildProbePlan({ modelArtifactId: ARTIFACT, modelName: 'Sales', repeats, patterns });
  if (!built.ok) throw new Error(built.issues.join('; '));
  return built.plan;
}

/** A clock that moves one second per reading. */
function clock() {
  let time = Date.UTC(2026, 10, 13, 10, 0, 0);
  return () => new Date((time += 1_000));
}

const ok = (text = summaryText(3, ['total'])): FabricIqOutcome => ({ ok: true, text, truncated: false });
const failure = (message: string, code = 'tool_error'): FabricIqOutcome => ({ ok: false, code, message });

type Answer = FabricIqOutcome | ((index: number, args: Record<string, unknown>) => FabricIqOutcome | Promise<FabricIqOutcome>);

/** Records every call and how many were in flight at once. */
function fakeCall(answer: Answer = ok()) {
  const stats = { inFlight: 0, maxInFlight: 0 };
  let sent = 0;
  const call = vi.fn<FabricIqCall>(async (_tool, args) => {
    const index = sent++;
    stats.inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    // A macrotask, so queries launched together would overlap.
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      return typeof answer === 'function' ? await answer(index, args) : answer;
    } finally {
      stats.inFlight--;
    }
  });
  return { call, stats };
}

const daxOf = (call: ReturnType<typeof fakeCall>['call']) => call.mock.calls.map(([, args]) => (args.daxQueries as string[])[0]);

describe('runProbePlan', () => {
  describe('a plan that runs', () => {
    it('sends the queries one at a time, pattern by pattern with every repeat together, as ExecuteQuery with one query and 50 rows', async () => {
      const plan = planOf(2);
      const { call, stats } = fakeCall();
      await runProbePlan({ plan, call, gate: new ProbeGate(plan) });

      expect(call).toHaveBeenCalledTimes(6);
      expect(stats.maxInFlight).toBe(1);
      expect(call.mock.calls.every(([tool]) => tool === 'ExecuteQuery')).toBe(true);
      expect(daxOf(call)).toEqual(plan.patterns.flatMap((pattern) => [pattern.dax, pattern.dax]));
      for (const [, args] of call.mock.calls) {
        expect(args).toEqual({ artifactId: ARTIFACT, daxQueries: [expect.any(String)], maxRows: 50 });
      }
    });

    it('asks for the rows the caller says, and passes the signal to every call', async () => {
      const plan = planOf(1);
      const { call } = fakeCall();
      const controller = new AbortController();
      await runProbePlan({ plan, call, gate: new ProbeGate(plan), maxRows: 20, signal: controller.signal });
      expect(call.mock.calls.every(([, args]) => args.maxRows === 20)).toBe(true);
      expect(call.mock.calls.every(([, , signal]) => signal === controller.signal)).toBe(true);
    });

    it('reports every query, as the gate recorded them, and what ran', async () => {
      const plan = planOf(2);
      const gate = new ProbeGate(plan);
      const summary = await runProbePlan({ plan, call: fakeCall().call, gate, now: clock() });

      expect(summary).toMatchObject({ executed: 6, failed: 0, skipped: 0, errors: [] });
      expect(summary.executions).toEqual(gate.executions());
      expect(summary.executions.map((execution) => execution.patternId)).toEqual(['agg', 'agg', 'slice', 'slice', 'time', 'time']);
      expect(summary.executions.map((execution) => execution.tier)).toEqual([
        'aggregate',
        'aggregate',
        'slice',
        'slice',
        'time-intelligence',
        'time-intelligence',
      ]);
      expect(summary.executions.every((execution) => execution.ok === true && execution.endedAt !== null)).toBe(true);
      expect(gate.remaining()).toBe(0);
    });

    it('records the window of each query: when it was sent and when the answer came', async () => {
      const plan = planOf(1);
      const summary = await runProbePlan({ plan, call: fakeCall().call, gate: new ProbeGate(plan), now: clock() });
      // The clock moves a second per reading: one when a query is sent, one when its answer comes.
      expect(summary.executions.map((execution) => [execution.startedAt, execution.endedAt])).toEqual([
        ['2026-11-13T10:00:01.000Z', '2026-11-13T10:00:02.000Z'],
        ['2026-11-13T10:00:03.000Z', '2026-11-13T10:00:04.000Z'],
        ['2026-11-13T10:00:05.000Z', '2026-11-13T10:00:06.000Z'],
      ]);
      expect(summary.startedAt).toBe('2026-11-13T10:00:01.000Z');
      expect(summary.endedAt).toBe('2026-11-13T10:00:06.000Z');
    });

    it('reads the time itself when it is not given one', async () => {
      const plan = planOf(1);
      const before = Date.now();
      const summary = await runProbePlan({ plan, call: fakeCall().call, gate: new ProbeGate(plan) });
      expect(Date.parse(summary.startedAt ?? '')).toBeGreaterThanOrEqual(before);
      expect(Date.parse(summary.endedAt ?? '')).toBeLessThanOrEqual(Date.now());
    });

    it('hands back a copy of what the gate recorded', async () => {
      const plan = planOf(1);
      const gate = new ProbeGate(plan);
      const summary = await runProbePlan({ plan, call: fakeCall().call, gate });
      summary.executions[0].ok = false;
      expect(gate.executions()[0].ok).toBe(true);
    });

    it('counts the answer of a summary-only caller as a success, and any other answer that is not an error', async () => {
      const plan = planOf(1);
      for (const text of [summaryText(12, ['Year', 'total']), summaryText(0, []), FIXTURES.executeMetadata]) {
        const summary = await runProbePlan({ plan, call: fakeCall(ok(text)).call, gate: new ProbeGate(plan) });
        expect(summary).toMatchObject({ executed: 3, failed: 0 });
      }
    });
  });

  describe('progress', () => {
    it('reports after every query: how many are done, how many there are, and which one it was', async () => {
      const plan = planOf(2);
      const progress: ProbeProgress[] = [];
      await runProbePlan({ plan, call: fakeCall().call, gate: new ProbeGate(plan), onProgress: (p) => progress.push(p) });
      expect(progress).toEqual([
        { done: 1, total: 6, label: 'agg 1/2' },
        { done: 2, total: 6, label: 'agg 2/2' },
        { done: 3, total: 6, label: 'slice 1/2' },
        { done: 4, total: 6, label: 'slice 2/2' },
        { done: 5, total: 6, label: 'time 1/2' },
        { done: 6, total: 6, label: 'time 2/2' },
      ]);
    });

    it('reports a query that failed or that the gate refused too', async () => {
      const plan = planOf(1);
      const progress: ProbeProgress[] = [];
      const gate = fakeGate((args) => ((args.daxQueries as string[])[0] === PATTERNS[1].dax ? { approve: false, reason: 'Not today' } : undefined));
      const { call } = fakeCall((index) => (index === 0 ? failure('Bad.') : ok()));
      await runProbePlan({ plan, call, gate, onProgress: (p) => progress.push(p) });
      expect(progress).toEqual([
        { done: 1, total: 3, label: 'agg 1/1' },
        { done: 2, total: 3, label: 'slice 1/1' },
        { done: 3, total: 3, label: 'time 1/1' },
      ]);
    });

    it('is reported while the run goes on, not at the end', async () => {
      const plan = planOf(1);
      const calls: string[] = [];
      const { call } = fakeCall(() => {
        calls.push('call');
        return ok();
      });
      await runProbePlan({ plan, call, gate: new ProbeGate(plan), onProgress: () => calls.push('progress') });
      expect(calls).toEqual(['call', 'progress', 'call', 'progress', 'call', 'progress']);
    });

    it('goes on when the progress display throws', async () => {
      const plan = planOf(1);
      const gate = new ProbeGate(plan);
      const summary = await runProbePlan({
        plan,
        call: fakeCall().call,
        gate,
        onProgress: () => {
          throw new Error('display broke');
        },
      });
      expect(summary).toMatchObject({ executed: 3, failed: 0 });
      expect(gate.executions().every((execution) => execution.endedAt !== null)).toBe(true);
    });
  });

  describe('queries that fail', () => {
    it('counts a query that Fabric IQ answers with an error text as failed, closes it on the gate as not ok and goes on', async () => {
      const plan = planOf(2);
      const gate = new ProbeGate(plan);
      const { call } = fakeCall((index) => (index === 1 ? ok(FIXTURES.executeError) : ok()));
      const summary = await runProbePlan({ plan, call, gate });
      expect(summary).toMatchObject({ executed: 5, failed: 1, skipped: 0 });
      expect(summary.errors).toEqual([
        "agg: DAX query syntax error: Query (1, 10) Failed to resolve name 'NoSuchTable'. It is not a valid table, variable, or function name.",
      ]);
      expect(summary.executions.map((execution) => execution.ok)).toEqual([true, false, true, true, true, true]);
      expect(call).toHaveBeenCalledTimes(6);
    });

    it('counts a failed call and a call that rejects as failed, without echoing what was thrown', async () => {
      const plan = planOf(1);
      const { call } = fakeCall((index) => {
        if (index === 0) return failure('Fabric IQ is busy.', 'rate_limited');
        if (index === 1) throw new Error('https://secret.example/?token=abc exploded');
        return ok();
      });
      const summary = await runProbePlan({ plan, call, gate: new ProbeGate(plan) });
      expect(summary).toMatchObject({ executed: 1, failed: 2 });
      expect(summary.errors).toEqual(['agg: Fabric IQ is busy.', 'slice: Fabric IQ could not be reached.']);
      expect(JSON.stringify(summary)).not.toContain('secret');
    });

    it('turns a refusal that arrives as a normal answer into a failure', async () => {
      const plan = planOf(1);
      const summary = await runProbePlan({ plan, call: fakeCall(ok(FIXTURES.schemaBadArtifact)).call, gate: new ProbeGate(plan), maxConsecutiveFailures: 10 });
      expect(summary).toMatchObject({ executed: 0, failed: 3 });
      expect(summary.errors[0]).toMatch(/^agg: The 'ArtifactId' parameter must be a valid non-empty GUID/);
    });

    it('turns a JSON error cut by a summary-only bridge into a failure', async () => {
      const plan = planOf(1);
      const cut = FIXTURES.schemaBadArtifact.slice(0, 300);
      const summary = await runProbePlan({ plan, call: fakeCall(ok(cut)).call, gate: new ProbeGate(plan), maxConsecutiveFailures: 10 });
      expect(summary).toMatchObject({ executed: 0, failed: 3 });
    });

    it('counts an empty answer as a failure', async () => {
      const plan = planOf(1);
      const summary = await runProbePlan({ plan, call: fakeCall(ok('')).call, gate: new ProbeGate(plan), maxConsecutiveFailures: 10 });
      expect(summary).toMatchObject({ executed: 0, failed: 3 });
    });

    it('stops after three failures in a row and says how many queries did not run', async () => {
      const plan = planOf(2);
      const gate = new ProbeGate(plan);
      const { call } = fakeCall(failure('The model is not available.'));
      const summary = await runProbePlan({ plan, call, gate });
      expect(call).toHaveBeenCalledTimes(3);
      expect(summary).toMatchObject({ executed: 0, failed: 3, skipped: 3 });
      expect(summary.errors).toEqual([
        'agg: The model is not available.',
        'slice: The model is not available.',
        'Stopped after 3 queries failed in a row; 3 of 6 did not run.',
      ]);
      expect(summary.executions).toHaveLength(3);
      expect(gate.remaining()).toBe(3);
    });

    it('does not stop when a success breaks the streak', async () => {
      const plan = planOf(2);
      const { call } = fakeCall((index) => (index % 2 === 0 ? failure('Bad.') : ok()));
      const summary = await runProbePlan({ plan, call, gate: new ProbeGate(plan) });
      expect(call).toHaveBeenCalledTimes(6);
      expect(summary).toMatchObject({ executed: 3, failed: 3, skipped: 0 });
    });

    it('stops after the number of failures it is told to, and never when told so', async () => {
      const plan = planOf(2);
      const first = fakeCall(failure('Bad.'));
      const one = await runProbePlan({ plan, call: first.call, gate: new ProbeGate(plan), maxConsecutiveFailures: 1 });
      expect(first.call).toHaveBeenCalledTimes(1);
      expect(one.errors.at(-1)).toBe('Stopped after 1 queries failed in a row; 5 of 6 did not run.');

      const never = fakeCall(failure('Bad.'));
      await runProbePlan({ plan, call: never.call, gate: new ProbeGate(plan), maxConsecutiveFailures: Infinity });
      expect(never.call).toHaveBeenCalledTimes(6);
    });

    it('does not report a stop when the last query was the one that failed', async () => {
      const plan = planOf(1);
      const summary = await runProbePlan({ plan, call: fakeCall(failure('Bad.')).call, gate: new ProbeGate(plan), maxConsecutiveFailures: 3 });
      expect(summary).toMatchObject({ failed: 3, skipped: 0 });
      expect(summary.errors.some((error) => error.startsWith('Stopped'))).toBe(false);
    });
  });

  describe('errors', () => {
    it('lists at most 5, each short, and always says why the run stopped', async () => {
      const patterns: Pattern[] = Array.from({ length: 8 }, (_, index) => ({
        id: `p${index}`,
        tier: 'aggregate',
        description: 'x',
        dax: `EVALUATE ROW("t", [Measure ${index}])`,
        weight: 1,
      }));
      const plan = planOf(1, patterns);
      const { call } = fakeCall((index) => failure(`Failure ${index}: ${'long text '.repeat(60)}`));
      const summary = await runProbePlan({ plan, call, gate: new ProbeGate(plan), maxConsecutiveFailures: 7 });

      expect(summary).toMatchObject({ failed: 7, skipped: 1 });
      expect(summary.errors).toHaveLength(5);
      expect(summary.errors.every((error) => error.length <= 200)).toBe(true);
      expect(summary.errors.slice(0, 4).map((error) => error.slice(0, 12))).toEqual(['p0: Failure ', 'p1: Failure ', 'p2: Failure ', 'p3: Failure ']);
      expect(summary.errors[4]).toBe('Stopped after 7 queries failed in a row; 1 of 8 did not run.');
    });

    it('lists the same error once', async () => {
      const plan = planOf(3, [PATTERNS[0]]);
      const summary = await runProbePlan({ plan, call: fakeCall(failure('Same.')).call, gate: new ProbeGate(plan), maxConsecutiveFailures: 10 });
      expect(summary.failed).toBe(3);
      expect(summary.errors).toEqual(['agg: Same.']);
    });

    it('holds no identifiers, e-mail addresses or line breaks', async () => {
      const plan = planOf(1, [PATTERNS[0]]);
      const message = 'Item fab1c00d-0000-4000-8000-00000000000d of ana@contoso.com failed\nsecond line RootActivityId: fab1c013-0000-4000-8000-000000000013';
      const summary = await runProbePlan({ plan, call: fakeCall(failure(message)).call, gate: new ProbeGate(plan) });
      expect(summary.errors).toEqual(['agg: Item <id> of <user> failed']);
    });
  });

  describe('the gate', () => {
    it('refuses every query when no plan was approved, and nothing is sent', async () => {
      const plan = planOf(2);
      const { call } = fakeCall();
      const summary = await runProbePlan({ plan, call, gate: new ProbeGate() });
      expect(call).not.toHaveBeenCalled();
      expect(summary).toMatchObject({ executed: 0, failed: 0, skipped: 6, startedAt: null, endedAt: null, executions: [] });
      expect(summary.errors).toEqual(['agg: No probe plan has been approved', 'slice: No probe plan has been approved', 'time: No probe plan has been approved']);
    });

    it('refuses the queries of a second run of the same plan, because the budget is used up', async () => {
      const plan = planOf(2);
      const gate = new ProbeGate(plan);
      await runProbePlan({ plan, call: fakeCall().call, gate });
      const { call } = fakeCall();
      const second = await runProbePlan({ plan, call, gate });
      expect(call).not.toHaveBeenCalled();
      expect(second).toMatchObject({ executed: 0, skipped: 6 });
      expect(second.errors).toContain('agg: Probe budget used up');
      expect(second.executions).toHaveLength(6);
    });

    it('refuses queries that are not in the plan the admin approved', async () => {
      const approved = planOf(1);
      const tampered: ProbePlan = {
        ...approved,
        patterns: approved.patterns.map((pattern) => ({ ...pattern, dax: pattern.id === 'slice' ? 'EVALUATE ROW("x", [Secret])' : pattern.dax })),
      };
      const { call } = fakeCall();
      const summary = await runProbePlan({ plan: tampered, call, gate: new ProbeGate(approved) });
      expect(call).toHaveBeenCalledTimes(2);
      expect(daxOf(call)).not.toContain('EVALUATE ROW("x", [Secret])');
      expect(summary).toMatchObject({ executed: 2, skipped: 1 });
      expect(summary.errors).toEqual(['slice: Not part of the approved probe plan']);
    });

    it('refuses queries on another model', async () => {
      const approved = planOf(1);
      const { call } = fakeCall();
      const summary = await runProbePlan({ plan: { ...approved, modelArtifactId: 'bbbbbbbb-0000-4000-8000-000000000002' }, call, gate: new ProbeGate(approved) });
      expect(call).not.toHaveBeenCalled();
      expect(summary.errors).toContain('agg: Different semantic model');
    });

    it('refuses queries when more than 100 rows are asked for', async () => {
      const plan = planOf(1);
      const { call } = fakeCall();
      const summary = await runProbePlan({ plan, call, gate: new ProbeGate(plan), maxRows: 500 });
      expect(call).not.toHaveBeenCalled();
      expect(summary.skipped).toBe(3);
      expect(summary.errors[0]).toBe('agg: Set maxRows to 100 or less');
    });

    it('goes on with the next query when the gate refuses one', async () => {
      const plan = planOf(1);
      const gate = fakeGate((args) => (args.daxQueries as string[])[0] === PATTERNS[1].dax ? { approve: false, reason: 'Not today' } : undefined);
      const { call } = fakeCall();
      const summary = await runProbePlan({ plan, call, gate });
      expect(call).toHaveBeenCalledTimes(2);
      expect(summary).toMatchObject({ executed: 2, skipped: 1 });
      expect(summary.errors).toEqual(['slice: Not today']);
    });

    it('does not send a query the gate approved as metadata, or as another pattern, or for several patterns', async () => {
      const plan = planOf(1, [PATTERNS[0]]);
      for (const decision of [
        { approve: true, kind: 'metadata' },
        { approve: true, kind: 'probe', patternIds: ['other'] },
        { approve: true, kind: 'probe', patternIds: ['agg', 'agg'] },
        { approve: true, kind: 'probe', patternIds: [] },
      ] as GateDecision[]) {
        const { call } = fakeCall();
        const summary = await runProbePlan({ plan, call, gate: fakeGate(() => decision) });
        expect(call).not.toHaveBeenCalled();
        expect(summary.errors).toEqual(['agg: The gate did not approve this query as a probe']);
      }
    });

    it('treats a gate that throws as a refusal', async () => {
      const plan = planOf(1, [PATTERNS[0]]);
      const gate = fakeGate(() => {
        throw new Error('broken');
      });
      const { call } = fakeCall();
      const summary = await runProbePlan({ plan, call, gate });
      expect(call).not.toHaveBeenCalled();
      expect(summary).toMatchObject({ skipped: 1, errors: ['agg: The gate could not check this query'] });
    });

    it('asks the gate before every query and records each one before it is sent and closes it after the answer', async () => {
      const plan = planOf(1, [PATTERNS[0]]);
      const events: string[] = [];
      const gate = fakeGate(undefined, events);
      const { call } = fakeCall(() => {
        events.push('call');
        return ok();
      });
      await runProbePlan({ plan, call, gate, now: clock() });
      expect(events).toEqual(['check', 'record', 'call', 'complete:true']);
    });

    it('closes a query that failed as not ok', async () => {
      const plan = planOf(1, [PATTERNS[0]]);
      const events: string[] = [];
      await runProbePlan({ plan, call: fakeCall(failure('Bad.')).call, gate: fakeGate(undefined, events) });
      expect(events).toEqual(['check', 'record', 'complete:false']);
    });
  });

  describe('the Stop button', () => {
    it('sends nothing when the signal is already aborted', async () => {
      const plan = planOf(2);
      const controller = new AbortController();
      controller.abort();
      const progress = vi.fn();
      const { call } = fakeCall();
      const summary = await runProbePlan({ plan, call, gate: new ProbeGate(plan), signal: controller.signal, onProgress: progress });
      expect(call).not.toHaveBeenCalled();
      expect(progress).not.toHaveBeenCalled();
      expect(summary).toEqual({
        executions: [],
        executed: 0,
        failed: 0,
        skipped: 6,
        errors: ['Stopped by the admin; 6 of 6 queries did not run.'],
        startedAt: null,
        endedAt: null,
      });
    });

    it('returns what it did so far when the signal aborts between queries', async () => {
      const plan = planOf(2);
      const controller = new AbortController();
      const gate = new ProbeGate(plan);
      const { call } = fakeCall((index) => {
        if (index === 1) controller.abort();
        return ok();
      });
      const summary = await runProbePlan({ plan, call, gate, signal: controller.signal });
      expect(call).toHaveBeenCalledTimes(2);
      expect(summary).toMatchObject({ executed: 2, failed: 0, skipped: 4 });
      expect(summary.errors).toEqual(['Stopped by the admin; 4 of 6 queries did not run.']);
      expect(summary.executions).toHaveLength(2);
      expect(summary.executions.every((execution) => execution.endedAt !== null && execution.ok === true)).toBe(true);
      expect(summary.startedAt).not.toBeNull();
      expect(summary.endedAt).not.toBeNull();
    });

    it('closes the query that was running as not ok when the signal aborts during it, and runs no more', async () => {
      const plan = planOf(2);
      const controller = new AbortController();
      const gate = new ProbeGate(plan);
      const { call } = fakeCall((index) => {
        if (index === 2) {
          controller.abort();
          throw new DOMException('stopped', 'AbortError');
        }
        return ok();
      });
      const summary = await runProbePlan({ plan, call, gate, signal: controller.signal });
      expect(call).toHaveBeenCalledTimes(3);
      expect(summary).toMatchObject({ executed: 2, failed: 1, skipped: 3 });
      expect(summary.errors).toEqual([
        'slice: The query was stopped before it answered.',
        'Stopped by the admin; 3 of 6 queries did not run.',
      ]);
      expect(summary.executions.map((execution) => [execution.patternId, execution.ok])).toEqual([
        ['agg', true],
        ['agg', true],
        ['slice', false],
      ]);
      expect(summary.executions.every((execution) => execution.endedAt !== null)).toBe(true);
    });

    it('stops when the call says it was cancelled even if the signal does not', async () => {
      const plan = planOf(2);
      const { call } = fakeCall((index) => (index === 0 ? failure('Cancelled.', 'aborted') : ok()));
      const summary = await runProbePlan({ plan, call, gate: new ProbeGate(plan) });
      expect(call).toHaveBeenCalledTimes(1);
      expect(summary).toMatchObject({ executed: 0, failed: 1, skipped: 5 });
      expect(summary.errors.at(-1)).toBe('Stopped by the admin; 5 of 6 queries did not run.');
    });

    it('does not report a stop when the signal aborts after the last query', async () => {
      const plan = planOf(1);
      const controller = new AbortController();
      const { call } = fakeCall((index) => {
        if (index === 2) controller.abort();
        return ok();
      });
      const summary = await runProbePlan({ plan, call, gate: new ProbeGate(plan), signal: controller.signal });
      expect(summary).toMatchObject({ executed: 3, skipped: 0, errors: [] });
    });
  });

  describe('plans of other shapes', () => {
    it('does nothing for a plan with no queries', async () => {
      const plan: ProbePlan = { ...planOf(1), patterns: [] };
      const { call } = fakeCall();
      const summary: ProbeRunSummary = await runProbePlan({ plan, call, gate: new ProbeGate() });
      expect(call).not.toHaveBeenCalled();
      expect(summary).toEqual({ executions: [], executed: 0, failed: 0, skipped: 0, errors: [], startedAt: null, endedAt: null });
    });

    it('does nothing for a plan whose patterns are not to run at all', async () => {
      const built = planOf(1);
      const plan: ProbePlan = { ...built, patterns: built.patterns.map((p) => ({ ...p, executions: 0 })) };
      const { call } = fakeCall();
      expect(await runProbePlan({ plan, call, gate: new ProbeGate(plan) })).toMatchObject({ executed: 0, skipped: 0 });
      expect(call).not.toHaveBeenCalled();
    });

    it('runs each pattern as many times as the plan shares out to it, which follows its weight', async () => {
      const weighted = PATTERNS.map((p, i) => ({ ...p, weight: [0.2, 0.5, 0.3][i] }));
      const plan = planOf(2, weighted);
      expect(plan.patterns.map((p) => [p.id, p.executions])).toEqual([['agg', 1], ['slice', 3], ['time', 2]]);
      const progress: ProbeProgress[] = [];
      const summary = await runProbePlan({ plan, call: fakeCall().call, gate: new ProbeGate(plan), onProgress: (p) => progress.push(p) });
      expect(summary).toMatchObject({ executed: 6, failed: 0, skipped: 0 });
      expect(progress.map((p) => p.label)).toEqual(['agg 1/1', 'slice 1/3', 'slice 2/3', 'slice 3/3', 'time 1/2', 'time 2/2']);
    });

    it('runs one pattern five times, the most a plan allows', async () => {
      const plan = planOf(5, [PATTERNS[0]]);
      const progress: ProbeProgress[] = [];
      const summary = await runProbePlan({ plan, call: fakeCall().call, gate: new ProbeGate(plan), onProgress: (p) => progress.push(p) });
      expect(summary.executed).toBe(5);
      expect(progress.map((p) => p.label)).toEqual(['agg 1/5', 'agg 2/5', 'agg 3/5', 'agg 4/5', 'agg 5/5']);
    });
  });
});

/** A gate that decides with `decide` when that returns something, and otherwise says yes to the pattern whose query it is given. */
function fakeGate(decide?: (args: { daxQueries?: unknown }) => GateDecision | undefined, events: string[] = []): ProbeRunGate {
  const plan = planOf(1);
  const real = new ProbeGate(plan);
  return {
    check(args) {
      events.push('check');
      return decide?.(args) ?? real.check(args);
    },
    record(ids, at) {
      events.push('record');
      real.record(ids, at);
    },
    complete(ids, at, succeeded) {
      events.push(`complete:${succeeded}`);
      real.complete(ids, at, succeeded);
    },
    executions: () => real.executions(),
  };
}
