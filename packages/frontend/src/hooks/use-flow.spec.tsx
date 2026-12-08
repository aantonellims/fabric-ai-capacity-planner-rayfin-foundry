import { act, renderHook, waitFor } from '@testing-library/react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CREDENTIAL_REMEDY, DEFAULT_DAY_CHOICE } from '@/lib/advisor/baseline';
import type { SecurityReading } from '@/lib/advisor/fabric-iq/security';
import type { LoadSource, ScenarioMarks } from '@/lib/advisor/tools';
import { EMPTY_MARKS, costSignature, describeLoad, effectiveEvidence } from '@/lib/advisor/tools';
import { stubCapacityBaseline } from '@/lib/advisor/services';
import { summarizeAgents, usageOf, type CostHistory } from '@/lib/flow/history';
import { EVERY_MODEL, type ModelAllowance } from '@/lib/flow/allowance';
import type { Catalog, FlowServices, SecurityRequest } from '@/lib/flow/services';
import { modelProfileId, modelWorkloadId, withAgentCost, withHandStarter, withModelWorkloads } from '@/lib/flow/workloads';
import { agentFromRows, agentRowsSource } from '@/lib/planner/agent-basis';
import { DEFAULT_RLS_EXTRA_PCT, daxFromMean, daxMean } from '@/lib/planner/dax-cost';
import { defaultScenario, withMeasuredProfile } from '@/lib/planner/scenario';
import type { Scenario } from '@/lib/planner/types';
import { CATALOG, ELSEWHERE, F8, FINANCE, SALES, baselineWithDays, capacity, failure, fakeFlowServices as services, historyFromFuamRows, historyOf, historyWithBurst, historyWithHeavy, hour, model } from '@/test/fake-flow';
import { costedProfile } from '@/test/costed';

import { useFlow } from './use-flow';

/** The cost profile of a model, when it is a parametric one. */
function parametricProfile(scenario: Scenario, modelId: string) {
  const profile = scenario.profiles.find((p) => p.id === modelProfileId(modelId));
  return profile?.kind === 'parametric' ? profile : undefined;
}

/** A history in which every model asked for has 100 queries that cost 1 CU second each. */
const historyOfTwoModels = () =>
  vi.fn(async (request: Parameters<FlowServices['readHistory']>[0]) => ({
    ok: true as const,
    history: {
      ...historyOf(205, 899_830),
      queries: Object.fromEntries(request.modelIds.map((id) => [id, usageOf([hour({ itemId: id, operation: 'Query', operations: 100, cuSeconds: 100 })])])),
    },
  }));

/** What the harness tells the advisor's marks about, for the tests to look at. */
const noteImportedLoad = vi.fn();
const noteCostEvidence = vi.fn();

/** The plan and the advisor's marks held as the app holds them. */
function useHarness(flowServices: FlowServices) {
  const [scenario, setScenario] = useState<Scenario>(defaultScenario);
  const ref = useRef(scenario);
  const getScenario = useCallback(() => ref.current, []);
  const applyScenario = useCallback((next: Scenario) => {
    ref.current = next;
    setScenario(next);
  }, []);
  const [marks, setMarks] = useState<ScenarioMarks>(EMPTY_MARKS);
  const advisor = useMemo(
    () => ({
      loadSource: describeLoad(scenario, marks.load) as LoadSource,
      evidenceLevel: effectiveEvidence(scenario, marks.evidence),
      probe: null,
      holdsProbeCosts: () => false,
      noteImportedLoad: (baseline: Scenario['baseline'], load: LoadSource) => {
        noteImportedLoad(baseline, load);
        setMarks((m) => ({ ...m, load: { ...load, snapshot: baseline } }));
      },
      noteCostEvidence: (level: 'L1' | 'L2', next: Scenario) => {
        noteCostEvidence(level, next);
        setMarks((m) => ({ ...m, evidence: { level, signature: costSignature(next) } }));
      },
    }),
    [scenario, marks]
  );
  const flow = useFlow({ services: flowServices, scenario, getScenario, applyScenario, advisor, utcOffsetHours: () => 0 });
  return { flow, scenario, advisor, noteImportedLoad, noteCostEvidence, applyScenario };
}

beforeEach(() => {
  noteImportedLoad.mockClear();
  noteCostEvidence.mockClear();
});

async function ready(flowServices: FlowServices) {
  const hook = renderHook(() => useHarness(flowServices));
  await waitFor(() => expect(hook.result.current.flow.catalog.status).toBe('ready'));
  return hook;
}

describe('useFlow: the catalog', () => {
  it('loads the models and capacities the admin can see', async () => {
    const { result } = await ready(services());
    expect(result.current.flow.catalog).toEqual({ status: 'ready', catalog: CATALOG });
  });

  it('explains why the catalog could not be read, and reads it again on request', async () => {
    const loadCatalog = vi.fn().mockResolvedValueOnce(failure()).mockResolvedValue({ ok: true, catalog: CATALOG });
    const { result } = renderHook(() => useHarness(services({ loadCatalog })));
    await waitFor(() => expect(result.current.flow.catalog.status).toBe('failed'));
    expect(result.current.flow.catalog).toMatchObject({ failure: { remedy: CREDENTIAL_REMEDY } });

    act(() => result.current.flow.retryCatalog());
    expect(result.current.flow.catalog.status).toBe('loading');
    await waitFor(() => expect(result.current.flow.catalog.status).toBe('ready'));
    expect(loadCatalog).toHaveBeenCalledTimes(2);
  });

  it('treats a catalog read that throws as a failure, not a crash', async () => {
    const { result } = renderHook(() => useHarness(services({ loadCatalog: vi.fn().mockRejectedValue(new Error('boom')) })));
    await waitFor(() => expect(result.current.flow.catalog.status).toBe('failed'));
  });

  describe('with an allow-list', () => {
    const allowing = (allowance: ModelAllowance, over: Partial<FlowServices> = {}) =>
      services({ loadCatalog: vi.fn(async () => ({ ok: true as const, catalog: { ...CATALOG, allowance } })), ...over });

    it('lists only the models the app may read, whatever the source lists', async () => {
      const { result } = await ready(allowing({ mode: 'list', ids: new Set([FINANCE.id]) }));
      expect(result.current.flow.catalog).toMatchObject({ status: 'ready', catalog: { models: [FINANCE], allowance: { mode: 'list' } } });
    });

    it('lists no model when the app may read none, and keeps the capacities', async () => {
      const { result } = await ready(allowing({ mode: 'not-configured' }));
      expect(result.current.flow.catalog).toMatchObject({ status: 'ready', catalog: { models: [], allowance: { mode: 'not-configured' } } });
      expect(result.current.flow.catalog.status === 'ready' && result.current.flow.catalog.catalog.capacities).toEqual(CATALOG.capacities);
    });

    it('does not add a model found by link or id that the app may not read, and does not even look for its capacity', async () => {
      const capacityOfModel = vi.fn(async () => F8);
      const { result } = await ready(allowing({ mode: 'list', ids: new Set([FINANCE.id]) }, { capacityOfModel }));
      await act(async () => result.current.flow.addFound({ artifactId: SALES.id.toUpperCase(), name: 'Sales', workspaceName: 'AI CU Planner' }));
      expect(result.current.flow.selected).toEqual([]);
      expect(capacityOfModel).not.toHaveBeenCalled();
      await act(async () => result.current.flow.addFound({ artifactId: FINANCE.id, name: 'Finance', workspaceName: 'AI CU Planner' }));
      expect(result.current.flow.selected.map((m) => m.name)).toEqual(['Finance']);
    });
  });
});

describe('useFlow: choosing a model', () => {
  it('puts one workload per model in the plan, with no users yet, and finds the capacity', async () => {
    const { result } = await ready(services());
    act(() => result.current.flow.select(SALES));

    expect(result.current.flow.selected).toEqual([SALES]);
    expect(result.current.scenario.workloads.map((w) => [w.id, w.name, w.dailyActiveUsers])).toEqual([[modelWorkloadId(SALES.id), 'Sales', 0]]);
    expect(result.current.flow.capacity?.name).toBe('capacity001');
    expect(result.current.flow.sku).toEqual({ name: 'F8', source: 'fabric' });
    await waitFor(() => expect(result.current.flow.load.status).toBe('ready'));
  });

  it('plans one capacity at a time: a model on another capacity is not added', async () => {
    const { result } = await ready(services());
    act(() => result.current.flow.select(SALES));
    act(() => result.current.flow.select(ELSEWHERE));
    expect(result.current.flow.selected.map((m) => m.name)).toEqual(['Sales']);
    act(() => result.current.flow.select(FINANCE));
    expect(result.current.flow.selected.map((m) => m.name)).toEqual(['Sales', 'Finance']);
  });

  it('starts over when the last model is taken away, putting the starter workload back', async () => {
    const { result } = await ready(services());
    act(() => result.current.flow.select(SALES));
    await waitFor(() => expect(result.current.flow.history.status).toBe('ready'));
    act(() => result.current.flow.deselect(SALES.id));
    expect(result.current.flow.selected).toEqual([]);
    expect(result.current.flow.cost).toEqual({ acceptThin: false });
    expect(result.current.flow.load.status).toBe('idle');
    expect(result.current.flow.history.status).toBe('idle');
    expect(result.current.scenario.workloads[0]).toMatchObject({ name: 'Data agent on a semantic model', dailyActiveUsers: 200 });
  });

  it('uses the size the planner models when Fabric cannot say, and asks the admin when nothing fits', async () => {
    const catalog: Catalog = { models: [SALES], capacities: [capacity({ sku: 'PPU', skuSource: 'metrics' })], allowance: EVERY_MODEL };
    const { result } = await ready(services({ loadCatalog: vi.fn(async () => ({ ok: true as const, catalog })) }));
    act(() => result.current.flow.select(SALES));
    expect(result.current.flow.sku).toBeNull();
    expect(result.current.flow.load.status).toBe('idle');

    act(() => result.current.flow.setSku('F16'));
    expect(result.current.flow.sku).toEqual({ name: 'F16', source: 'picked' });
    await waitFor(() => expect(result.current.flow.load.status).toBe('ready'));
    expect(result.current.scenario.baseline.currentSku).toBe('F16');
  });

  it('finds a model by link and adds it, asking for the capacity when the metrics model does not know it', async () => {
    const { result } = await ready(services());
    await act(async () => result.current.flow.addFound({ artifactId: 'D0000000-0000-0000-0000-00000000000D', name: 'New model', workspaceName: 'Sandbox' }));
    expect(result.current.flow.selected[0]).toMatchObject({ id: 'd0000000-0000-0000-0000-00000000000d', name: 'New model', capacityId: '' });
    expect(result.current.flow.needsCapacity).toBe(true);
    expect(result.current.flow.capacity).toBeNull();
    expect(result.current.flow.load.status).toBe('idle');

    act(() => result.current.flow.setCapacity(F8.toUpperCase()));
    expect(result.current.flow.needsCapacity).toBe(false);
    expect(result.current.flow.capacity?.id).toBe(F8);
    await waitFor(() => expect(result.current.flow.load.status).toBe('ready'));
  });

  it('adds a model the list has, and a found model whose capacity the metrics model knows', async () => {
    const capacityOfModel = vi.fn(async () => F8);
    const { result } = await ready(services({ capacityOfModel }));
    await act(async () => result.current.flow.addFound({ artifactId: SALES.id.toUpperCase(), name: 'Sales', workspaceName: null }));
    expect(capacityOfModel).not.toHaveBeenCalled();
    await act(async () => result.current.flow.addFound({ artifactId: 'e0000000-0000-0000-0000-00000000000e', name: 'Known elsewhere', workspaceName: null }));
    expect(result.current.flow.selected.map((m) => m.capacityId)).toEqual([F8, F8]);
  });
});

describe('useFlow: the load of the capacity', () => {
  it('reads it and puts it in the plan, keeping the growth the admin assumed, and says where it came from', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.applyScenario({ ...hook.result.current.scenario, baseline: { ...hook.result.current.scenario.baseline, growthPct: 15 } }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.load.status).toBe('ready'));
    await waitFor(() => expect(hook.result.current.advisor.loadSource.source).toBe('fuam'));

    const { baseline } = hook.result.current.scenario;
    expect(baseline).toMatchObject({ currentSku: 'F8', preset: 'custom', growthPct: 15 });
    expect(baseline.hourlyPct).toHaveLength(24);
    expect(hook.result.current.noteImportedLoad).toHaveBeenCalledWith(expect.objectContaining({ currentSku: 'F8' }), { source: 'fuam', stale: false });
    expect(hook.result.current.flow.patterns?.sentences.length).toBeGreaterThan(0);
    expect(hook.result.current.flow.readiness.capacity).toBe(true);
  });

  it('reads the capacity the model runs on, relative to its size, for 14 days', async () => {
    const readLoad = vi.fn(async (request: Parameters<FlowServices['readLoad']>[0]) => ({ ok: true as const, baseline: stubCapacityBaseline({ currentSku: request.sku }) }));
    const { result } = await ready(services({ readLoad }));
    act(() => result.current.flow.select(SALES));
    await waitFor(() => expect(readLoad).toHaveBeenCalled());
    expect(readLoad.mock.calls[0][0]).toMatchObject({ capacityId: F8, capacityName: 'capacity001', sku: 'F8', days: 14, utcOffsetHours: 0 });
  });

  it('switches between the busy day and the typical day without reading again', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.load.status).toBe('ready'));
    await waitFor(() => expect(hook.result.current.scenario.baseline.preset).toBe('custom'));
    const busy = hook.result.current.scenario.baseline.hourlyPct;

    act(() => hook.result.current.flow.setMode('typical'));
    await waitFor(() => expect(hook.result.current.scenario.baseline.hourlyPct).not.toEqual(busy));
    expect(hook.result.current.flow.mode).toBe('typical');
    expect(Math.max(...hook.result.current.scenario.baseline.hourlyPct)).toBeLessThan(Math.max(...busy));
  });

  it('builds the plan from the working days, and follows the days the admin chooses without reading again', async () => {
    const readLoad = vi.fn(async (request: Parameters<FlowServices['readLoad']>[0]) => ({ ok: true as const, baseline: baselineWithDays({ currentSku: request.sku }) }));
    const hook = await ready(services({ readLoad }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.load.status).toBe('ready'));
    await waitFor(() => expect(hook.result.current.scenario.baseline.preset).toBe('custom'));

    // A working day carries the full load, so the plan holds it, not the weekend-diluted average of the fourteen days.
    expect(hook.result.current.flow.dayChoice).toEqual(DEFAULT_DAY_CHOICE);
    expect(hook.result.current.flow.profile).toMatchObject({ selectable: true, days: 10 });
    expect(hook.result.current.flow.readDays).toHaveLength(14);
    const working = hook.result.current.scenario.baseline.hourlyPct;
    expect(Math.max(...working)).toBeGreaterThan(40);

    // Sunday 8 Nov, as it was, is a fifth of that.
    act(() => hook.result.current.flow.setDayChoice({ mode: 'one', average: 'working', one: '2026-11-08' }));
    await waitFor(() => expect(hook.result.current.scenario.baseline.hourlyPct).not.toEqual(working));
    expect(hook.result.current.flow.profile).toMatchObject({ days: 1, dates: ['2026-11-08'], label: 'Sun 8 Nov' });
    expect(Math.max(...hook.result.current.scenario.baseline.hourlyPct)).toBeCloseTo(Math.max(...working) * 0.2, 0);
    expect(readLoad).toHaveBeenCalledTimes(1);

    // Back to several days, the weekend. The choice stays when the load is read again, and starts over with the flow.
    act(() => hook.result.current.flow.setDayChoice({ mode: 'average', average: 'weekend', one: null }));
    await waitFor(() => expect(hook.result.current.flow.profile).toMatchObject({ days: 4 }));
    act(() => hook.result.current.flow.rereadLoad());
    await waitFor(() => expect(readLoad).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.result.current.flow.profile).toMatchObject({ days: 4 }));

    act(() => hook.result.current.flow.reset());
    expect(hook.result.current.flow.dayChoice).toEqual(DEFAULT_DAY_CHOICE);
  });

  it('says nothing about days for a reading that came without its hours', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.load.status).toBe('ready'));
    expect(hook.result.current.flow.profile).toMatchObject({ selectable: false, days: 0 });
  });

  it('explains a failed read and reads again on request', async () => {
    const readLoad = vi
      .fn()
      .mockResolvedValueOnce(failure({ message: 'The Capacity Metrics model could not read its data.' }))
      .mockResolvedValue({ ok: true, baseline: stubCapacityBaseline({ currentSku: 'F8' }) });
    const { result } = await ready(services({ readLoad }));
    act(() => result.current.flow.select(SALES));
    await waitFor(() => expect(result.current.flow.load.status).toBe('failed'));
    expect(result.current.flow.load).toMatchObject({ failure: { message: 'The Capacity Metrics model could not read its data.' } });
    expect(result.current.flow.readiness.capacity).toBe(false);

    act(() => result.current.flow.rereadLoad());
    await waitFor(() => expect(result.current.flow.load.status).toBe('ready'));
  });

  it('ignores a reading that arrives after the admin moved on', async () => {
    let release: (value: Awaited<ReturnType<FlowServices['readLoad']>>) => void = () => undefined;
    const readLoad = vi.fn(() => new Promise<Awaited<ReturnType<FlowServices['readLoad']>>>((resolve) => (release = resolve)));
    const { result } = await ready(services({ readLoad }));
    act(() => result.current.flow.select(SALES));
    await waitFor(() => expect(readLoad).toHaveBeenCalled());
    expect(result.current.flow.load.status).toBe('reading');

    act(() => result.current.flow.deselect(SALES.id));
    await act(async () => release({ ok: true, baseline: stubCapacityBaseline({ currentSku: 'F8' }) }));
    expect(result.current.flow.load.status).toBe('idle');
    expect(result.current.scenario.baseline.preset).toBe('business');
  });

  it('shows how far a read has got', async () => {
    let report: (done: number, total: number) => void = () => undefined;
    const readLoad = vi.fn((request: Parameters<FlowServices['readLoad']>[0]) => {
      report = request.onProgress ?? report;
      return new Promise<Awaited<ReturnType<FlowServices['readLoad']>>>(() => undefined);
    });
    const { result } = await ready(services({ readLoad }));
    act(() => result.current.flow.select(SALES));
    await waitFor(() => expect(readLoad).toHaveBeenCalled());
    expect(result.current.flow.load).toEqual({ status: 'reading', done: 0, total: 14 });
    act(() => report(5, 14));
    expect(result.current.flow.load).toEqual({ status: 'reading', done: 5, total: 14 });
  });
});

describe('useFlow: the cost of a query', () => {
  const meanOf = (scenario: Scenario, modelId: string) => {
    const profile = parametricProfile(scenario, modelId);
    return profile ? daxMean(profile.daxCuMedian, profile.daxCuP95) : undefined;
  };

  it('sets each model’s cost from the average of its own queries when there are enough, and marks the plan as measured', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));

    expect(parametricProfile(hook.result.current.scenario, SALES.id)).toMatchObject({ kind: 'parametric', name: 'Sales', agentCuSeconds: 0 });
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(0.6, 4);
    expect(hook.result.current.noteCostEvidence).toHaveBeenCalledWith('L2', expect.anything());
    await waitFor(() => expect(hook.result.current.advisor.evidenceLevel).toBe('L2'));
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'history', queries: 156, thin: false, burst: false, basis: 'average', roles: false });
    expect(hook.result.current.flow.calibrations[SALES.id].dax.mean).toBeCloseTo(0.6, 6);
    expect(hook.result.current.flow.readiness.cost).toBe(true);
  });

  it('counts the DAX only, so the data agents of the capacity do not move the forecast: it is never better than medium', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.advisor.evidenceLevel).toBe('L2'));
    await waitFor(() => expect(hook.result.current.advisor.loadSource.source).toBe('fuam'));

    expect(hook.result.current.scenario.workloads[0]).toMatchObject({ daxOnThisCapacity: true, agentOnThisCapacity: false });
    const { confidence } = hook.result.current.flow;
    expect(confidence.level).toBe('medium');
    expect(confidence.factors.find((f) => f.key === 'dax')).toMatchObject({ state: 'good', text: 'Measured on this model: 156 queries.' });
    expect(confidence.factors.find((f) => f.key === 'agent')?.text).toMatch(/^Not counted/);
    expect(confidence.next).toMatch(/Fabric data agent, count its cost too/);
  });

  it('is never better than medium when the data agent’s cost is worked out from the billing rows of the capacity’s own agents', async () => {
    const several: CostHistory = {
      ...historyOf(0, 0),
      ...summarizeAgents([
        hour({ itemId: 'agent-1', itemName: 'one', operation: 'AI Query', operations: 150, cuSeconds: 450_000 }),
        hour({ itemId: 'agent-2', itemName: 'two', operation: 'AI Query', operations: 50, cuSeconds: 400_000 }),
      ]),
    };
    const hook = await ready(services({ readHistory: vi.fn(async () => ({ ok: true as const, history: several })) }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.advisor.evidenceLevel).toBe('L2'));
    await waitFor(() => expect(hook.result.current.advisor.loadSource.source).toBe('fuam'));

    // The cost of a billing row is not the cost of a question: the plan has a figure only once rows per question are given.
    const source = agentRowsSource(hook.result.current.flow.calibrations[SALES.id].agent, 14);
    expect(source).toMatchObject({ rows: 200, agents: 2 });
    const worked = agentFromRows(source!, { rowsPerQuestion: 2 })!;
    expect(worked.cuSeconds).toBe(8500);
    act(() => hook.result.current.applyScenario(withAgentCost(hook.result.current.scenario, { counted: true, cuSeconds: worked.cuSeconds, basis: worked.basis })));
    expect(hook.result.current.flow.confidence).toMatchObject({ level: 'medium' });
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'agent')).toMatchObject({ state: 'fair' });
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'agent')?.text).toContain('Worked out from the cost of 200 billing rows of 2 other data agents');

    // The same number typed, without the basis, is the admin's own.
    act(() => hook.result.current.applyScenario(withAgentCost(hook.result.current.scenario, { cuSeconds: 6000 })));
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'agent')?.text).toBe('Your own estimate, from the tokens you entered or a number you typed.');
    expect(hook.result.current.flow.confidence.level).toBe('medium');
  });

  it('does not use a sample that is too thin by itself, and uses it when the admin says to', async () => {
    const hook = await ready(services({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyOf(205, 899_830, 6) })) }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('ready'));
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'none' });
    expect(hook.result.current.flow.calibrations[SALES.id].dax.sufficiency).toBe('thin');
    expect(hook.result.current.flow.readiness.cost).toBe(false);
    expect(hook.result.current.noteCostEvidence).not.toHaveBeenCalled();
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBe(0);

    act(() => hook.result.current.flow.chooseHistory({ acceptThin: true }));
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(0.6, 4);
    expect(hook.result.current.flow.cost).toEqual({ acceptThin: true });
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'history', queries: 6, thin: true, burst: false, basis: 'average', roles: false });
    expect(hook.result.current.flow.readiness.cost).toBe(true);
  });

  it('plans with the figure the admin chooses, and says which: the average, P95 or the heaviest query', async () => {
    const hook = await ready(services({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyWithHeavy() })) }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(352.52 / 980, 3);
    // Most of the queries ran together, and the average is what they drag away: it is said while the plan holds it.
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ basis: 'average', burst: true });

    // 95 in 100 queries ran in hours at 1.2 or less.
    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id, basis: 'p95' }));
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(1.2, 3);
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', basis: 'p95', burst: false });
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'dax')?.text).toMatch(/Planned with the 95th percentile of a query, not the expected cost/);

    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id, basis: 'heaviest' }));
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(15.008, 3);
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', basis: 'heaviest' });
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'dax')?.text).toMatch(/Planned with the heaviest query seen: a cautious figure/);

    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id, basis: 'average' }));
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(352.52 / 980, 3);
  });

  it('keeps the figure it chose when the history is read again, and gives it up to a number the admin types', async () => {
    const readHistory = vi.fn(async () => ({ ok: true as const, history: historyWithHeavy() }));
    const hook = await ready(services({ readHistory }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id, basis: 'heaviest' }));

    act(() => hook.result.current.flow.retryHistory());
    await waitFor(() => expect(readHistory).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('ready'));
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(15.008, 3);
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', basis: 'heaviest' });

    act(() => hook.result.current.flow.editCost(SALES.id, { mean: 3 }));
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'own' });
    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id, basis: 'p95' }));
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', basis: 'p95' });
  });

  it('does nothing when there is no history to choose', async () => {
    const hook = await ready(services({ readHistory: vi.fn(async () => failure()) }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('failed'));
    act(() => hook.result.current.flow.chooseHistory());
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBe(0);
    expect(hook.result.current.flow.readiness.cost).toBe(false);
  });

  it('leaves the cost empty for a model with no queries to learn from, and counts it once the admin types one', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(FINANCE));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('ready'));
    expect(hook.result.current.flow.calibrations[FINANCE.id].dax.sufficiency).toBe('none');
    expect(meanOf(hook.result.current.scenario, FINANCE.id)).toBe(0);
    expect(hook.result.current.flow.daxSources[FINANCE.id]).toEqual({ kind: 'none' });
    expect(hook.result.current.flow.readiness.cost).toBe(false);
    expect(hook.result.current.flow.confidence.level).toBe('low');
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'dax')?.text).toMatch(/^Not measured: the planner does not guess it/);
    // FUAM is the source, which keeps daily totals: a pilot measures further, not test queries.
    expect(hook.result.current.flow.confidence.next).toMatch(/a pilot with a few users/);
    expect(hook.result.current.flow.confidence.next).not.toMatch(/test queries/);

    act(() => hook.result.current.flow.editCost(FINANCE.id, { mean: 2 }));
    expect(hook.result.current.flow.readiness.cost).toBe(true);
    expect(hook.result.current.flow.daxSources[FINANCE.id]).toEqual({ kind: 'own' });
  });

  it('becomes the admin’s own number when the admin edits what the history gave, and the step counts as done', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));

    act(() => hook.result.current.flow.editCost(SALES.id, { mean: 2.5 }));
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(2.5, 4);
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'own' });
    expect(hook.result.current.advisor.evidenceLevel).toBe('L0');
    expect(hook.result.current.flow.readiness.cost).toBe(true);
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'dax')?.text).toBe('Typed by you.');
  });

  it('gives the cost back as not measured when the admin clears what the history gave', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));

    act(() => hook.result.current.flow.editCost(SALES.id, { mean: 0 }));
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBe(0);
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'none' });
    expect(hook.result.current.flow.readiness.cost).toBe(false);
  });

  it('writes how many queries a question runs without calling it a measurement of the DAX', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));

    act(() => hook.result.current.flow.editCost(SALES.id, { queriesPerQuestion: 4 }));
    expect(parametricProfile(hook.result.current.scenario, SALES.id)?.queriesPerQuestion).toBe(4);
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(0.6, 4);
    expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history');
    expect(hook.result.current.flow.acks.cost).toBe(false);
  });

  it('goes back to what the history measured for one model, and leaves the other alone', async () => {
    const hook = await ready(services({ readHistory: historyOfTwoModels() }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    act(() => hook.result.current.flow.select(FINANCE));
    await waitFor(() => expect(hook.result.current.flow.daxSources[FINANCE.id]?.kind).toBe('history'));

    act(() => hook.result.current.flow.editCost(SALES.id, { mean: 9 }));
    act(() => hook.result.current.flow.editCost(FINANCE.id, { mean: 7 }));
    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id }));
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(1, 4);
    expect(meanOf(hook.result.current.scenario, FINANCE.id)).toBeCloseTo(7, 4);
    expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history');
    expect(hook.result.current.flow.daxSources[FINANCE.id]?.kind).toBe('own');
  });

  it('applies a new history for the models that are chosen now, and not for ones that were taken away', async () => {
    const readHistory = historyOfTwoModels();
    const hook = await ready(services({ readHistory }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    act(() => hook.result.current.flow.select(FINANCE));
    await waitFor(() => expect(readHistory).toHaveBeenCalledTimes(2));
    expect(readHistory.mock.calls[1][0].modelIds.sort()).toEqual([FINANCE.id, SALES.id].sort());
    await waitFor(() => expect(meanOf(hook.result.current.scenario, FINANCE.id)).toBeCloseTo(1, 4));
  });
});

describe('useFlow: the days the cost of a query is read from', () => {
  // Sales' queries by UTC day, against a reading of 2 to 15 November (Monday to Sunday, twice): the working days of the
  // reading (10 of them, 6 with queries) cost 230 CU-s over 195 queries, the weekend 20 over 100, and all of them 250 over 295.
  const days = [
    ['2026-11-03', 40, 40],
    ['2026-11-04', 30, 60],
    ['2026-11-05', 50, 50],
    ['2026-11-06', 20, 30],
    ['2026-11-07', 60, 12],
    ['2026-11-08', 40, 8],
    ['2026-11-09', 10, 5],
    ['2026-11-10', 45, 45],
  ] as const;
  const WORKING = '10 working days (Mon 2 Nov to Fri 13 Nov)';
  const mean = (scenario: Scenario) => {
    const profile = parametricProfile(scenario, SALES.id);
    return profile ? daxMean(profile.daxCuMedian, profile.daxCuP95) : undefined;
  };
  const fuamServices = () =>
    services({
      readLoad: vi.fn(async (request: Parameters<FlowServices['readLoad']>[0]) => ({ ok: true as const, baseline: baselineWithDays({ currentSku: request.sku }) })),
      readHistory: vi.fn(async () => ({ ok: true as const, history: historyFromFuamRows(days) })),
    });
  /** The flow with Sales chosen, its load read and its cost made from the working days. */
  async function onWorkingDays() {
    const hook = await ready(fuamServices());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(mean(hook.result.current.scenario)).toBeCloseTo(230 / 195, 4));
    return hook;
  }

  it('reads the cost from the days picked, the working days to start: the load and the cost describe the same days', async () => {
    const hook = await onWorkingDays();
    const { flow } = hook.result.current;
    expect(flow.costDays).toEqual({
      choice: 'picked',
      available: true,
      label: WORKING,
      dates: ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'],
      days: 10,
      offsetHours: 0,
    });
    expect(flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', queries: 195 });
    expect(flow.calibrations[SALES.id].dax).toMatchObject({ queries: 195, scope: { label: WORKING, picked: 10, offsetHours: 0 } });
    // The other side of the choice is every day of the history, untouched by the pick.
    expect(flow.calibrationsAll[SALES.id].dax).toMatchObject({ queries: 295 });
    expect(flow.calibrationsAll[SALES.id].dax.scope).toBeUndefined();
    expect(flow.calibrationsAll[SALES.id].dax.mean).toBeCloseTo(250 / 295, 6);
  });

  it('makes the cost again from the days the admin picks: one day as it was, two as one total', async () => {
    const hook = await onWorkingDays();
    act(() => hook.result.current.flow.setDayChoice({ mode: 'average', average: ['2026-11-04', '2026-11-05'], one: null }));
    await waitFor(() => expect(mean(hook.result.current.scenario)).toBeCloseTo(110 / 80, 4));
    expect(hook.result.current.flow.calibrations[SALES.id].dax).toMatchObject({ queries: 80, scope: { label: 'Wed 4 Nov and Thu 5 Nov', picked: 2 } });
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', queries: 80, thin: false });

    act(() => hook.result.current.flow.setDayChoice({ mode: 'one', average: 'working', one: '2026-11-05' }));
    await waitFor(() => expect(mean(hook.result.current.scenario)).toBeCloseTo(1, 4));
    expect(hook.result.current.flow.calibrations[SALES.id].dax).toMatchObject({ queries: 50, p95: null, scope: { label: 'Thu 5 Nov', picked: 1 } });
  });

  it('gives the figure up when the days picked hold too few queries, and takes the history again when the admin accepts them', async () => {
    const hook = await onWorkingDays();
    // Friday 6 has 20 queries: a thin sample is not used by itself, and the cost is empty again, not a guess.
    act(() => hook.result.current.flow.setDayChoice({ mode: 'one', average: 'working', one: '2026-11-06' }));
    await waitFor(() => expect(mean(hook.result.current.scenario)).toBe(0));
    expect(hook.result.current.flow.calibrations[SALES.id].dax).toMatchObject({ sufficiency: 'thin', queries: 20 });
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'none' });
    expect(hook.result.current.flow.readiness.cost).toBe(false);

    act(() => hook.result.current.flow.chooseHistory({ acceptThin: true }));
    expect(mean(hook.result.current.scenario)).toBeCloseTo(30 / 20, 4);
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', queries: 20, thin: true });
    expect(hook.result.current.flow.readiness.cost).toBe(true);
  });

  it('gives the figure up for days with no query at all, and reads them again when the days change back', async () => {
    const hook = await onWorkingDays();
    act(() => hook.result.current.flow.setDayChoice({ mode: 'one', average: 'working', one: '2026-11-14' }));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'none' }));
    expect(hook.result.current.flow.calibrations[SALES.id].dax).toMatchObject({ sufficiency: 'none', queries: 0, mean: null });
    expect(mean(hook.result.current.scenario)).toBe(0);

    act(() => hook.result.current.flow.setDayChoice(DEFAULT_DAY_CHOICE));
    await waitFor(() => expect(mean(hook.result.current.scenario)).toBeCloseTo(230 / 195, 4));
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', queries: 195 });
  });

  it('reads every day when the admin says so, and goes back to the days picked', async () => {
    const hook = await onWorkingDays();
    act(() => hook.result.current.flow.setCostDays('all'));
    await waitFor(() => expect(mean(hook.result.current.scenario)).toBeCloseTo(250 / 295, 4));
    expect(hook.result.current.flow.costDays).toMatchObject({ choice: 'all', available: true });
    expect(hook.result.current.flow.calibrations[SALES.id].dax).toMatchObject({ queries: 295 });
    expect(hook.result.current.flow.calibrations[SALES.id].dax.scope).toBeUndefined();
    // The days picked are still measured, so the choice can show what each gives.
    expect(hook.result.current.flow.calibrationsPicked[SALES.id].dax).toMatchObject({ queries: 195, scope: { picked: 10 } });

    // Every day gives a sample the days picked do not: another day picked is not what limits it any more.
    act(() => hook.result.current.flow.setDayChoice({ mode: 'one', average: 'working', one: '2026-11-06' }));
    expect(mean(hook.result.current.scenario)).toBeCloseTo(250 / 295, 4);

    act(() => hook.result.current.flow.setCostDays('picked'));
    await waitFor(() => expect(hook.result.current.flow.calibrations[SALES.id].dax.queries).toBe(20));
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'none' });
  });

  it('leaves a number the admin typed alone when other days are picked', async () => {
    const hook = await onWorkingDays();
    act(() => hook.result.current.flow.editCost(SALES.id, { mean: 3 }));
    act(() => hook.result.current.flow.setDayChoice({ mode: 'average', average: ['2026-11-04', '2026-11-05'], one: null }));
    await waitFor(() => expect(hook.result.current.flow.calibrations[SALES.id].dax.queries).toBe(80));
    expect(mean(hook.result.current.scenario)).toBeCloseTo(3, 4);
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'own' });
  });

  it('keeps the plan on the figure it chose, the P95 by day for one, until the days no longer give it', async () => {
    const week = [...days, ['2026-11-11', 25, 25], ['2026-11-12', 15, 45]] as const;
    const hook = await ready(
      services({
        readLoad: vi.fn(async (request: Parameters<FlowServices['readLoad']>[0]) => ({ ok: true as const, baseline: baselineWithDays({ currentSku: request.sku }) })),
        readHistory: vi.fn(async () => ({ ok: true as const, history: historyFromFuamRows(week) })),
      })
    );
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.calibrations[SALES.id]?.dax.scope?.picked).toBe(10));
    // Working days with queries: 3, 4, 5, 6, 9, 10, 11, 12: eight days, so a P95 by day exists.
    expect(hook.result.current.flow.calibrations[SALES.id].dax.p95).not.toBeNull();
    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id, basis: 'p95' }));
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ basis: 'p95' });

    // Two days have no P95 by day: the plan is back on the average, which is what those days give.
    act(() => hook.result.current.flow.setDayChoice({ mode: 'average', average: ['2026-11-04', '2026-11-05'], one: null }));
    await waitFor(() => expect(hook.result.current.flow.calibrations[SALES.id].dax.queries).toBe(80));
    expect(hook.result.current.flow.calibrations[SALES.id].dax.p95).toBeNull();
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', basis: 'average' });
    expect(mean(hook.result.current.scenario)).toBeCloseTo(110 / 80, 4);
  });

  it('reads every day when the pick cannot limit it: a reading with no days to pick, another source, or a load set by import', async () => {
    // No hours in the reading, so no days to pick.
    const bare = await ready(services({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyFromFuamRows(days) })) }));
    act(() => bare.result.current.flow.select(SALES));
    await waitFor(() => expect(bare.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    expect(bare.result.current.flow.costDays).toEqual({ choice: 'picked', available: false, label: '', dates: [], days: 0, offsetHours: 0 });
    expect(bare.result.current.flow.calibrations[SALES.id].dax).toMatchObject({ queries: 295 });

    // A load the import dialog set has no days to pick either.
    const hook = await onWorkingDays();
    act(() => hook.result.current.flow.noteImported({ source: 'fuam', stale: false, sparse: false, windowDays: 14 }));
    await waitFor(() => expect(hook.result.current.flow.costDays.available).toBe(false));
    await waitFor(() => expect(mean(hook.result.current.scenario)).toBeCloseTo(250 / 295, 4));

    // The Capacity Metrics app keeps hours, and its figures are read over every day.
    const app = await onWorkingDays();
    act(() => app.result.current.flow.setSource('capacity-metrics'));
    await waitFor(() => expect(app.result.current.flow.costDays.available).toBe(false));
  });

  it('starts again with the days picked when the flow starts over', async () => {
    const hook = await onWorkingDays();
    act(() => hook.result.current.flow.setCostDays('all'));
    expect(hook.result.current.flow.costDays.choice).toBe('all');
    act(() => hook.result.current.flow.reset());
    expect(hook.result.current.flow.costDays.choice).toBe('picked');
  });
});

describe('useFlow: row-level security', () => {
  const rlsOf = (scenario: Scenario, modelId: string) => parametricProfile(scenario, modelId)?.rlsExtraPct;
  const meanOf = (scenario: Scenario, modelId: string) => {
    const profile = parametricProfile(scenario, modelId);
    return profile ? daxMean(profile.daxCuMedian, profile.daxCuP95) : undefined;
  };
  const answer = (rls: boolean | null, reason: string | null = null): SecurityReading => ({ rls, reason, aborted: false });
  const roles = () => vi.fn(async () => answer(true));
  /** Sales has too few queries in its history to rely on: its cost stays empty until test queries or a number replace it. */
  const thinHistory = () => vi.fn(async () => ({ ok: true as const, history: historyOf(205, 899_830, 6) }));
  /** What the test queries of the advisor leave in the plan: other numbers, and the advisor says it measured them. */
  const probe = (hook: Awaited<ReturnType<typeof ready>>) => {
    const next: Scenario = {
      ...hook.result.current.scenario,
      profiles: hook.result.current.scenario.profiles.map((p) => (p.kind === 'parametric' ? { ...p, daxCuMedian: 3, daxCuP95: 30 } : p)),
    };
    act(() => {
      hook.result.current.applyScenario(next);
      hook.result.current.advisor.noteCostEvidence('L2', next);
    });
  };

  it('asks Power BI about each chosen model once', async () => {
    const asked: SecurityRequest[] = [];
    const readSecurity = vi.fn(async (request: SecurityRequest) => {
      asked.push(request);
      return answer(true);
    });
    const hook = await ready(services({ readSecurity }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.security[SALES.id]).toEqual({ status: 'known', rls: true }));
    expect(asked).toEqual([{ modelId: SALES.id, workspaceId: 'ws' }]);

    act(() => hook.result.current.flow.deselect(SALES.id));
    act(() => hook.result.current.flow.select(SALES));
    expect(readSecurity).toHaveBeenCalledTimes(1);
  });

  it('adds nothing for roles to a cost read from the history, and says what the history holds of them: the source cannot tell who ran its queries', async () => {
    const hook = await ready(services({ readSecurity: roles() }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.security[SALES.id]).toEqual({ status: 'known', rls: true }));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));

    expect(rlsOf(hook.result.current.scenario, SALES.id)).toBeUndefined();
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(0.6, 4);
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', roles: true });
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'dax')).toMatchObject({
      state: 'fair',
      text: 'Measured on this model: 156 queries. The model defines roles: the history has their cost for the queries that report viewers ran, and FUAM does not record roles, so it cannot say how many those were.',
    });
    expect(hook.result.current.flow.confidence.next).toMatch(/^The model defines roles and FUAM cannot say how much of the history comes from their members/);
  });

  it('keeps an extra the plan holds on a cost read from the history, across its figures, until the admin takes it off', async () => {
    const hook = await ready(services({ readHistory: vi.fn(async () => ({ ok: true as const, history: historyWithHeavy() })), readSecurity: roles() }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    expect(rlsOf(hook.result.current.scenario, SALES.id)).toBeUndefined();

    act(() => hook.result.current.flow.editCost(SALES.id, { rlsExtraPct: DEFAULT_RLS_EXTRA_PCT }));
    expect(rlsOf(hook.result.current.scenario, SALES.id)).toBe(DEFAULT_RLS_EXTRA_PCT);
    // It is still the history's cost, with the extra the admin added: an assumption, and said so.
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', roles: false });
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'dax')?.text).toMatch(/Plus an assumed 25% for row-level security, which is not measured\.$/);

    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id, basis: 'p95' }));
    expect(hook.result.current.flow.daxSources[SALES.id]).toMatchObject({ kind: 'history', basis: 'p95' });
    expect(rlsOf(hook.result.current.scenario, SALES.id)).toBe(DEFAULT_RLS_EXTRA_PCT);
    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id, basis: 'average' }));
    expect(rlsOf(hook.result.current.scenario, SALES.id)).toBe(DEFAULT_RLS_EXTRA_PCT);

    // Untick it: it stays off, the history being read again does not put it back.
    act(() => hook.result.current.flow.editCost(SALES.id, { rlsExtraPct: null }));
    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id, basis: 'p95' }));
    expect(parametricProfile(hook.result.current.scenario, SALES.id)).not.toHaveProperty('rlsExtraPct');
  });

  it('plans the extra cost for roles on a cost nothing measured, since a typed number says nothing about them', async () => {
    const hook = await ready(services({ readSecurity: roles() }));
    act(() => hook.result.current.flow.select(FINANCE));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('ready'));
    await waitFor(() => expect(rlsOf(hook.result.current.scenario, FINANCE.id)).toBe(DEFAULT_RLS_EXTRA_PCT));
    expect(hook.result.current.flow.daxSources[FINANCE.id]).toEqual({ kind: 'none' });
  });

  it('waits for the history before it plans the extra cost, so a model that has one never gets it for a moment', async () => {
    let giveHistory: () => void = () => undefined;
    const readHistory = vi.fn(
      () =>
        new Promise<{ ok: true; history: CostHistory }>((resolve) => {
          giveHistory = () => resolve({ ok: true, history: historyOf(205, 899_830) });
        })
    );
    const hook = await ready(services({ readHistory, readSecurity: roles() }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.security[SALES.id]).toEqual({ status: 'known', rls: true }));
    expect(hook.result.current.flow.history.status).toBe('reading');
    expect(rlsOf(hook.result.current.scenario, SALES.id)).toBeUndefined();

    await act(async () => giveHistory());
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    expect(rlsOf(hook.result.current.scenario, SALES.id)).toBeUndefined();
  });

  it('plans the extra cost for roles on test queries, which run as the app owner, and does not call that a measurement', async () => {
    const hook = await ready(services({ readHistory: thinHistory(), readSecurity: roles() }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(rlsOf(hook.result.current.scenario, SALES.id)).toBe(DEFAULT_RLS_EXTRA_PCT));

    probe(hook);
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'probes' });
    expect(rlsOf(hook.result.current.scenario, SALES.id)).toBe(DEFAULT_RLS_EXTRA_PCT);
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'dax')).toMatchObject({
      state: 'fair',
      text: 'Measured with test queries on the model. Plus an assumed 25% for row-level security, which is not measured.',
    });
    expect(hook.result.current.flow.confidence.next).toMatch(/Row-level security is an assumption/);
  });

  it('takes the extra cost off when the cost becomes the history, and plans it again when the admin types a number', async () => {
    const hook = await ready(services({ readSecurity: roles() }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    expect(rlsOf(hook.result.current.scenario, SALES.id)).toBeUndefined();

    act(() => hook.result.current.flow.editCost(SALES.id, { mean: 2 }));
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'own' });
    await waitFor(() => expect(rlsOf(hook.result.current.scenario, SALES.id)).toBe(DEFAULT_RLS_EXTRA_PCT));

    act(() => hook.result.current.flow.chooseHistory({ modelId: SALES.id }));
    expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history');
    await waitFor(() => expect(parametricProfile(hook.result.current.scenario, SALES.id)).not.toHaveProperty('rlsExtraPct'));
  });

  it('leaves the plan alone when Power BI says no roles are defined, or cannot say', async () => {
    const readSecurity = vi.fn(async (request: SecurityRequest) => {
      if (request.modelId === SALES.id) return answer(false);
      if (request.modelId === FINANCE.id) return answer(null, 'Power BI did not say whether the model defines roles.');
      throw new Error('boom');
    });
    const hook = await ready(services({ readSecurity }));
    act(() => hook.result.current.flow.select(SALES));
    act(() => hook.result.current.flow.select(FINANCE));
    await waitFor(() => expect(hook.result.current.flow.security[SALES.id]).toEqual({ status: 'known', rls: false }));
    await waitFor(() => expect(hook.result.current.flow.security[FINANCE.id]).toEqual({ status: 'unknown', reason: 'Power BI did not say whether the model defines roles.' }));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('ready'));
    expect(rlsOf(hook.result.current.scenario, SALES.id)).toBeUndefined();
    expect(rlsOf(hook.result.current.scenario, FINANCE.id)).toBeUndefined();
  });

  it('says it is reading while Power BI has not answered, and treats a request that throws as an unknown answer', async () => {
    let answerNow: (reading: SecurityReading) => void = () => undefined;
    const readSecurity = vi.fn((request: SecurityRequest) =>
      request.modelId === SALES.id ? new Promise<SecurityReading>((resolve) => (answerNow = resolve)) : Promise.reject(new Error('boom'))
    );
    const hook = await ready(services({ readSecurity }));
    act(() => hook.result.current.flow.select(SALES));
    act(() => hook.result.current.flow.select(FINANCE));
    expect(hook.result.current.flow.security[SALES.id]).toEqual({ status: 'reading' });
    await waitFor(() => expect(hook.result.current.flow.security[FINANCE.id]).toEqual({ status: 'unknown', reason: 'Power BI did not answer.' }));
    await act(async () => answerNow(answer(false)));
    expect(hook.result.current.flow.security[SALES.id]).toEqual({ status: 'known', rls: false });
  });

  it('lets the admin rule on it, and a reading that comes after does not undo that', async () => {
    let answerNow: (reading: SecurityReading) => void = () => undefined;
    const readSecurity = vi.fn(() => new Promise<SecurityReading>((resolve) => (answerNow = resolve)));
    const hook = await ready(services({ readSecurity }));
    act(() => hook.result.current.flow.select(FINANCE));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('ready'));
    act(() => hook.result.current.flow.editCost(FINANCE.id, { rlsExtraPct: null }));

    await act(async () => answerNow(answer(true)));
    expect(hook.result.current.flow.security[FINANCE.id]).toEqual({ status: 'known', rls: true });
    expect(rlsOf(hook.result.current.scenario, FINANCE.id)).toBeUndefined();
  });

  it('sets, limits and clears the extra cost of a cost nothing measured, and typing a number does not touch it', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(FINANCE));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('ready'));

    act(() => hook.result.current.flow.editCost(FINANCE.id, { rlsExtraPct: 40 }));
    expect(rlsOf(hook.result.current.scenario, FINANCE.id)).toBe(40);
    act(() => hook.result.current.flow.editCost(FINANCE.id, { rlsExtraPct: 9_000 }));
    expect(rlsOf(hook.result.current.scenario, FINANCE.id)).toBe(500);
    act(() => hook.result.current.flow.editCost(FINANCE.id, { rlsExtraPct: 0 }));
    expect(rlsOf(hook.result.current.scenario, FINANCE.id)).toBe(0);

    act(() => hook.result.current.flow.editCost(FINANCE.id, { rlsExtraPct: null }));
    expect(parametricProfile(hook.result.current.scenario, FINANCE.id)).not.toHaveProperty('rlsExtraPct');
    act(() => hook.result.current.flow.editCost(FINANCE.id, { rlsExtraPct: 20 }));
    act(() => hook.result.current.flow.editCost(FINANCE.id, { mean: 2, queriesPerQuestion: 4 }));
    expect(rlsOf(hook.result.current.scenario, FINANCE.id)).toBe(20);
  });
});

describe('useFlow: readiness and starting over', () => {
  it('is ready once the load, the usage and the cost are in', async () => {
    const hook = await ready(services());
    expect(hook.result.current.flow.readiness.ready).toBe(false);
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.readiness.capacity && hook.result.current.flow.readiness.cost).toBe(true));
    expect(hook.result.current.flow.readiness.missing).toEqual(['usage']);

    act(() =>
      hook.result.current.applyScenario({
        ...hook.result.current.scenario,
        workloads: hook.result.current.scenario.workloads.map((w) => ({ ...w, dailyActiveUsers: 200, questionsPerUserPerDay: 8 })),
      })
    );
    expect(hook.result.current.flow.readiness).toMatchObject({ ready: true, missing: [] });
  });

  it('takes the admin’s word for the load and the usage entered by hand, but not for a cost nobody gave, until a model is chosen instead', async () => {
    const { result } = await ready(services());
    act(() => result.current.flow.enterAllByHand());
    expect(result.current.flow.readiness).toMatchObject({ capacity: true, usage: true, cost: false, missing: ['cost'] });
    expect(result.current.flow.acks).toEqual({ capacity: true, usage: true, cost: true });

    // The cost is in once the admin types it, the data agent's own cost not being counted.
    const typed = withHandStarter(result.current.scenario);
    act(() => result.current.applyScenario({ ...typed, profiles: typed.profiles.map((p) => (p.kind === 'parametric' ? { ...p, ...daxFromMean(2) } : p)) }));
    expect(result.current.flow.readiness.ready).toBe(true);

    act(() => result.current.flow.select(SALES));
    expect(result.current.flow.acks).toEqual({ capacity: false, usage: false, cost: false });
    expect(result.current.flow.readiness.usage).toBe(false);
  });

  it('starts over on reset, but keeps the catalog', async () => {
    const loadCatalog = vi.fn(async () => ({ ok: true as const, catalog: CATALOG }));
    const hook = await ready(services({ loadCatalog }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    act(() => hook.result.current.flow.enterAllByHand());

    act(() => hook.result.current.flow.reset());
    expect(hook.result.current.flow.selected).toEqual([]);
    expect(hook.result.current.flow.cost).toEqual({ acceptThin: false });
    expect(hook.result.current.flow.load.status).toBe('idle');
    expect(hook.result.current.flow.mode).toBe('busy');
    expect(hook.result.current.flow.catalog.status).toBe('ready');
    expect(loadCatalog).toHaveBeenCalledTimes(1);
    act(() => hook.result.current.applyScenario(defaultScenario()));
    expect(hook.result.current.flow.readiness).toMatchObject({ capacity: false, usage: false, cost: false });
  });

  it('counts a plan from a file as the admin’s own unless it is only the starter, and still waits for a cost nobody gave', async () => {
    const { result } = await ready(services());
    // A file whose plan holds no cost: the load and the usage are the admin's, the cost is missing.
    act(() => result.current.flow.loadedFromFile(false));
    expect(result.current.flow.readiness).toMatchObject({ capacity: true, usage: true, cost: false, missing: ['cost'] });

    const typed = withHandStarter(result.current.scenario);
    act(() => result.current.applyScenario({ ...typed, profiles: typed.profiles.map((p) => (p.kind === 'parametric' ? { ...p, ...daxFromMean(2) } : p)) }));
    expect(result.current.flow.readiness.ready).toBe(true);
    act(() => result.current.flow.loadedFromFile(true));
    expect(result.current.flow.readiness.ready).toBe(false);
  });

  it('creates its services on first use, not before', async () => {
    const make = vi.fn(() => services());
    const hook = renderHook(() => useHarness(make as unknown as FlowServices));
    // The harness passes a function through: the hook calls it once, when the catalog is first loaded.
    await waitFor(() => expect(hook.result.current.flow.catalog.status).not.toBe('loading'));
    expect(make).toHaveBeenCalledTimes(1);
  });
});

describe('useFlow: moving to another capacity', () => {
  /** A reading that works for one capacity and fails for every other. */
  const readLoadFor = (okFor: string) =>
    vi.fn(async (request: Parameters<FlowServices['readLoad']>[0]) =>
      request.capacityId === okFor
        ? { ok: true as const, baseline: stubCapacityBaseline({ source: request.source, capacityName: request.capacityName, currentSku: request.sku }) }
        : failure({ message: 'The Capacity Metrics model could not be reached.' })
    );

  it('drops the load read for the first capacity, so it is not taken for the second one’s', async () => {
    const hook = await ready(services({ readLoad: readLoadFor(F8) }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.advisor.loadSource.source).toBe('fuam'));
    expect(hook.result.current.scenario.baseline.currentSku).toBe('F8');

    act(() => hook.result.current.flow.deselect(SALES.id));
    expect(hook.result.current.advisor.loadSource.source).toBe('manual');
    act(() => hook.result.current.flow.select(ELSEWHERE));
    await waitFor(() => expect(hook.result.current.flow.load.status).toBe('failed'));
    expect(hook.result.current.advisor.loadSource.source).toBe('manual');
    expect(hook.result.current.scenario.baseline.currentSku).not.toBe('F8');
    expect(hook.result.current.flow.readiness.capacity).toBe(false);
  });

  it('does not carry a size picked for one capacity over to the next', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    act(() => hook.result.current.flow.setSku('F16'));
    expect(hook.result.current.flow.sku).toEqual({ name: 'F16', source: 'picked' });

    act(() => hook.result.current.flow.deselect(SALES.id));
    act(() => hook.result.current.flow.select(ELSEWHERE));
    expect(hook.result.current.flow.sku?.source).toBe('metrics');
  });

  it('reads the load again for a size the admin picks, and does not use the old reading in the meantime', async () => {
    const readLoad = vi.fn(async (request: Parameters<FlowServices['readLoad']>[0]) => ({
      ok: true as const,
      baseline: stubCapacityBaseline({ source: request.source, currentSku: request.sku }),
    }));
    const hook = await ready(services({ readLoad }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.scenario.baseline.currentSku).toBe('F8'));

    act(() => hook.result.current.flow.setSku('F16'));
    expect(hook.result.current.advisor.loadSource.source).toBe('manual');
    await waitFor(() => expect(hook.result.current.scenario.baseline.currentSku).toBe('F16'));
    expect(readLoad.mock.calls.map((call) => call[0].sku)).toEqual(['F8', 'F16']);

    // The size it already has is a size it keeps: nothing is dropped and nothing is read again.
    act(() => hook.result.current.flow.setSku('F16'));
    expect(hook.result.current.advisor.loadSource.source).toBe('fuam');
    expect(readLoad).toHaveBeenCalledTimes(2);
  });

  it('does not count the load while a chosen model’s capacity is not known', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.readiness.capacity).toBe(true));

    act(() => hook.result.current.flow.select({ ...FINANCE, id: 'd0000000-0000-0000-0000-00000000000d', name: 'Mystery', capacityId: '' }));
    expect(hook.result.current.flow.needsCapacity).toBe(true);
    expect(hook.result.current.flow.readiness.capacity).toBe(false);

    act(() => hook.result.current.flow.setCapacity(F8));
    expect(hook.result.current.flow.needsCapacity).toBe(false);
    expect(hook.result.current.flow.readiness.capacity).toBe(true);
  });
});

describe('useFlow: numbers someone else set', () => {
  const probed = (scenario: Scenario): Scenario => ({
    ...scenario,
    profiles: scenario.profiles.map((p) => (p.kind === 'parametric' ? { ...p, daxCuMedian: 3, daxCuP95: 30 } : p)),
  });

  it('does not write a new reading over a DAX cost that was probed or edited since, but does for the model that was added', async () => {
    const hook = await ready(services({ readHistory: historyOfTwoModels() }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));

    act(() => hook.result.current.applyScenario(probed(hook.result.current.scenario)));
    act(() => hook.result.current.flow.select(FINANCE));
    await waitFor(() => expect(hook.result.current.flow.daxSources[FINANCE.id]?.kind).toBe('history'));
    expect(parametricProfile(hook.result.current.scenario, SALES.id)).toMatchObject({ daxCuMedian: 3, daxCuP95: 30 });
  });

  it('writes the history over it when the admin chooses the history', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    act(() => hook.result.current.applyScenario(probed(hook.result.current.scenario)));

    act(() => hook.result.current.flow.chooseHistory());
    const profile = parametricProfile(hook.result.current.scenario, SALES.id);
    expect(profile && daxMean(profile.daxCuMedian, profile.daxCuP95)).toBeCloseTo(0.6, 4);
  });

  it('gives a model added later the data agent choice the plan already has, and keeps the number of one that was edited', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    act(() => hook.result.current.applyScenario(withAgentCost(probed(hook.result.current.scenario), { counted: true, cuSeconds: 1700 })));

    act(() => hook.result.current.flow.select(FINANCE));
    await waitFor(() => expect(parametricProfile(hook.result.current.scenario, FINANCE.id)?.agentCuSeconds).toBe(1700));
    expect(hook.result.current.scenario.workloads.map((w) => w.agentOnThisCapacity)).toEqual([true, true]);
    expect(parametricProfile(hook.result.current.scenario, SALES.id)).toMatchObject({ agentCuSeconds: 1700, daxCuMedian: 3 });
  });

  it('counts probes as settling the cost: they measure the DAX, which is what the forecast counts', async () => {
    const thin = vi.fn(async () => ({ ok: true as const, history: historyOf(205, 899_830, 6) }));
    const hook = await ready(services({ readHistory: thin }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('ready'));
    expect(hook.result.current.flow.readiness.cost).toBe(false);

    const next = probed(hook.result.current.scenario);
    act(() => {
      hook.result.current.applyScenario(next);
      hook.result.current.advisor.noteCostEvidence('L2', next);
    });
    expect(hook.result.current.advisor.evidenceLevel).toBe('L2');
    expect(hook.result.current.flow.readiness.cost).toBe(true);
    expect(hook.result.current.flow.daxSources[SALES.id]).toEqual({ kind: 'probes' });
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'dax')?.text).toBe('Measured with test queries on the model.');
  });

  it('says how many of the chosen models were measured, not only the first', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    act(() => hook.result.current.flow.select(FINANCE));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('ready'));
    await waitFor(() => expect(parametricProfile(hook.result.current.scenario, FINANCE.id)).toBeDefined());

    const dax = () => hook.result.current.flow.confidence.factors.find((f) => f.key === 'dax')?.text;
    expect(dax()).toBe('Measured on 1 of 2 models. The others are not measured yet, or are your own numbers.');

    // Editing the one that was measured makes it the admin's own number as well.
    act(() => hook.result.current.applyScenario(probed(hook.result.current.scenario)));
    expect(dax()).not.toMatch(/^Measured on/);
  });
});

describe('useFlow: a pilot’s measured questions', () => {
  const pilot = (aiCuSeconds = 500) => ({
    kind: 'empirical' as const,
    id: 'pilot',
    name: 'Pilot',
    samples: Array.from({ length: 40 }, () => ({ queries: 3, daxCuSeconds: 4, aiCuSeconds })),
  });

  async function withPilot(aiCuSeconds = 500) {
    const readHistory = vi.fn(async () => ({ ok: true as const, history: historyOf(205, 899_830) }));
    const hook = await ready(services({ readHistory }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    act(() => hook.result.current.applyScenario(withMeasuredProfile(hook.result.current.scenario, pilot(aiCuSeconds), true)));
    return { hook, readHistory };
  }

  it('is what the plan rests on, and a reading that arrives later does not take it back', async () => {
    const { hook, readHistory } = await withPilot();
    expect(hook.result.current.advisor.evidenceLevel).toBe('L3');
    expect(hook.result.current.flow.pilot).toEqual({ questions: 40, withAgent: true });

    act(() => hook.result.current.flow.retryHistory());
    await waitFor(() => expect(readHistory).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.result.current.flow.history.status).toBe('ready'));
    expect(hook.result.current.scenario.workloads[0].profileId).toBe('pilot');
  });

  it('counts the data agent’s own cost when the pilot measured it, because the admin measured it on purpose', async () => {
    const { hook } = await withPilot(500);
    expect(hook.result.current.scenario.workloads[0]).toMatchObject({ mode: 'data-agent', agentOnThisCapacity: true });
    const agent = hook.result.current.flow.confidence.factors.find((f) => f.key === 'agent');
    expect(agent).toMatchObject({ state: 'good', text: 'Measured in a pilot with real users: 40 questions.' });
  });

  it('gives the model’s own cost back when the admin chooses the history', async () => {
    const { hook } = await withPilot();
    act(() => hook.result.current.flow.chooseHistory());
    expect(hook.result.current.scenario.workloads[0].profileId).toBe(modelProfileId(SALES.id));
    const profile = parametricProfile(hook.result.current.scenario, SALES.id);
    expect(profile && daxMean(profile.daxCuMedian, profile.daxCuP95)).toBeCloseTo(0.6, 4);
    expect(hook.result.current.flow.pilot).toBeNull();
    expect(hook.result.current.advisor.evidenceLevel).toBe('L2');
  });

  it('is not called firm when its file has no data agent cost and the plan counts the data agent', async () => {
    const { hook } = await withPilot(0);
    expect(hook.result.current.flow.pilot).toEqual({ questions: 40, withAgent: false });
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'agent')?.text).toMatch(/^Not counted/);

    act(() => hook.result.current.applyScenario(withAgentCost(hook.result.current.scenario, { counted: true })));
    const agent = hook.result.current.flow.confidence.factors.find((f) => f.key === 'agent');
    expect(agent?.state).toBe('fair');
    expect(agent?.text).toContain('measured no data agent cost');
  });
});

describe('useFlow: what the plan can hold', () => {
  it('holds as many models as the plan has room for, and takes one away to make room', async () => {
    const models = Array.from({ length: 13 }, (_, i) => model(`${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`, `Model ${i}`));
    const catalog: Catalog = { models, capacities: CATALOG.capacities, allowance: EVERY_MODEL };
    const hook = await ready(services({ loadCatalog: vi.fn(async () => ({ ok: true as const, catalog })) }));

    for (const m of models) act(() => hook.result.current.flow.select(m));
    expect(hook.result.current.flow.selected).toHaveLength(12);
    expect(hook.result.current.scenario.workloads).toHaveLength(12);
    expect(hook.result.current.flow.canSelectMore).toBe(false);

    act(() => hook.result.current.flow.deselect(models[0].id));
    expect(hook.result.current.flow.canSelectMore).toBe(true);
    act(() => hook.result.current.flow.select(models[12]));
    expect(hook.result.current.flow.selected.map((m) => m.name)).toContain('Model 12');
  });

  it('brings back the workload of a chosen model that was removed in the advanced settings, and keeps the one added by hand', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    const [workload] = hook.result.current.scenario.workloads;

    act(() => hook.result.current.applyScenario({ ...hook.result.current.scenario, workloads: [{ ...workload, id: 'by-hand', name: 'By hand' }] }));
    await waitFor(() => expect(hook.result.current.scenario.workloads.map((w) => w.id)).toContain(modelWorkloadId(SALES.id)));
    expect(hook.result.current.scenario.workloads.find((w) => w.id === modelWorkloadId(SALES.id))).toMatchObject({ dailyActiveUsers: 0 });
    expect(hook.result.current.scenario.workloads.map((w) => w.id)).toContain('by-hand');
    expect(hook.result.current.flow.readiness.usage).toBe(false);
  });

  it('ignores a lookup that finishes after the admin started over', async () => {
    let release: (capacityId: string | null) => void = () => undefined;
    const capacityOfModel = vi.fn(() => new Promise<string | null>((resolve) => (release = resolve)));
    const hook = await ready(services({ capacityOfModel }));

    let lookup: Promise<void> = Promise.resolve();
    act(() => {
      lookup = hook.result.current.flow.addFound({ artifactId: 'EEEEEEEE-0000-0000-0000-00000000000E', name: 'Found', workspaceName: null });
    });
    act(() => hook.result.current.flow.reset());
    await act(async () => {
      release(F8);
      await lookup;
    });
    expect(hook.result.current.flow.selected).toEqual([]);
    expect(hook.result.current.scenario.workloads[0].name).toBe('Data agent on a semantic model');
  });
});

describe('useFlow: a plan loaded from a file', () => {
  const saved = (users: number, questions: number): Scenario => {
    const plan = withModelWorkloads(defaultScenario(), [FINANCE], costedProfile());
    return { ...plan, workloads: plan.workloads.map((w) => ({ ...w, dailyActiveUsers: users, questionsPerUserPerDay: questions })) };
  };

  it('keeps its model workloads when the admin chooses a model afterwards', async () => {
    const hook = await ready(services());
    act(() => {
      hook.result.current.applyScenario(saved(150, 6));
      hook.result.current.flow.loadedFromFile(false);
    });
    expect(hook.result.current.flow.readiness).toMatchObject({ usage: true, ready: true });

    act(() => hook.result.current.flow.select(SALES));
    expect(hook.result.current.scenario.workloads.map((w) => [w.id, w.dailyActiveUsers])).toEqual([
      [modelWorkloadId(SALES.id), 0],
      [modelWorkloadId(FINANCE.id), 150],
    ]);
  });

  it('is not ready when the saved plan has no users yet', async () => {
    const hook = await ready(services());
    act(() => {
      hook.result.current.applyScenario(saved(0, 0));
      hook.result.current.flow.loadedFromFile(false);
    });
    expect(hook.result.current.flow.acks).toEqual({ capacity: true, cost: true, usage: false });
    expect(hook.result.current.flow.readiness).toMatchObject({ ready: false, missing: ['usage'] });
  });
});

describe('useFlow: the source of the load and the costs', () => {
  const meanOf = (scenario: Scenario, modelId: string) => {
    const profile = parametricProfile(scenario, modelId);
    return profile ? daxMean(profile.daxCuMedian, profile.daxCuP95) : undefined;
  };

  it('reads from FUAM until the admin chooses the Capacity Metrics app, and everything it reads says which', async () => {
    const loadCatalog = vi.fn(async () => ({ ok: true as const, catalog: CATALOG }));
    const readLoad = vi.fn(async (request: Parameters<FlowServices['readLoad']>[0]) => ({
      ok: true as const,
      baseline: stubCapacityBaseline({ source: request.source, currentSku: request.sku }),
    }));
    const readHistory = vi.fn(async () => ({ ok: true as const, history: historyOf(205, 899_830) }));
    const capacityOfModel = vi.fn(async () => F8);
    const hook = await ready(services({ loadCatalog, readLoad, readHistory, capacityOfModel }));
    expect(hook.result.current.flow.source).toBe('fuam');
    expect(loadCatalog).toHaveBeenCalledWith(expect.anything(), 'fuam');

    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.advisor.evidenceLevel).toBe('L2'));
    expect(readLoad).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'fuam' }));
    expect(readHistory).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'fuam' }));

    await act(async () => hook.result.current.flow.addFound({ artifactId: 'e0000000-0000-0000-0000-00000000000e', name: 'Known elsewhere', workspaceName: null }));
    expect(capacityOfModel).toHaveBeenCalledWith('e0000000-0000-0000-0000-00000000000e', 'fuam');
  });

  it('reads the models, the load and the costs again from the other source, keeping the models chosen and dropping what the first source gave', async () => {
    const loadCatalog = vi.fn(async () => ({ ok: true as const, catalog: CATALOG }));
    const readLoad = vi.fn(async (request: Parameters<FlowServices['readLoad']>[0]) => ({
      ok: true as const,
      baseline: stubCapacityBaseline({ source: request.source, currentSku: request.sku }),
    }));
    // The two sources do not say the same: 0.6 CU-s a query from FUAM, 0.36 from the Capacity Metrics app.
    const readHistory = vi.fn(async (request: Parameters<FlowServices['readHistory']>[0]) => ({
      ok: true as const,
      history: request.source === 'fuam' ? historyOf(205, 899_830) : historyWithBurst(),
    }));
    const hook = await ready(services({ loadCatalog, readLoad, readHistory }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.advisor.loadSource.source).toBe('fuam'));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(0.6, 4);

    act(() => hook.result.current.flow.setSource('capacity-metrics'));
    // Nothing the first source gave is taken for the second's: the list is read again, the load and the cost go.
    expect(hook.result.current.flow.source).toBe('capacity-metrics');
    expect(hook.result.current.flow.catalog.status).toBe('loading');
    expect(hook.result.current.advisor.loadSource.source).toBe('manual');
    expect(meanOf(hook.result.current.scenario, SALES.id)).not.toBeCloseTo(0.6, 4);
    expect(hook.result.current.flow.selected).toEqual([SALES]);

    await waitFor(() => expect(hook.result.current.flow.catalog.status).toBe('ready'));
    expect(loadCatalog).toHaveBeenLastCalledWith(expect.anything(), 'capacity-metrics');
    await waitFor(() => expect(hook.result.current.advisor.loadSource.source).toBe('capacity-metrics'));
    await waitFor(() => expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(0.3597, 3));
    expect(readLoad).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'capacity-metrics' }));
    expect(readHistory).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'capacity-metrics' }));
  });

  it('forgets a load the import dialog set, and keeps a cost the admin typed', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.daxSources[SALES.id]?.kind).toBe('history'));
    act(() => hook.result.current.flow.noteImported({ source: 'capacity-metrics', stale: false, sparse: false, windowDays: 14 }));
    act(() => hook.result.current.flow.editCost(SALES.id, { mean: 2 }));
    expect(hook.result.current.flow.imported).not.toBeNull();

    act(() => hook.result.current.flow.setSource('capacity-metrics'));
    expect(hook.result.current.flow.imported).toBeNull();
    expect(meanOf(hook.result.current.scenario, SALES.id)).toBeCloseTo(2, 4);
  });

  it('does nothing when the source chosen is the one it already reads from', async () => {
    const loadCatalog = vi.fn(async () => ({ ok: true as const, catalog: CATALOG }));
    const hook = await ready(services({ loadCatalog }));
    act(() => hook.result.current.flow.setSource('fuam'));
    expect(hook.result.current.flow.catalog.status).toBe('ready');
    expect(loadCatalog).toHaveBeenCalledTimes(1);
  });
});

describe('useFlow: a load the import dialog set', () => {
  it('is not written over by the flow’s own reading until the admin reads again', async () => {
    const readLoad = vi.fn(async (request: Parameters<FlowServices['readLoad']>[0]) => ({
      ok: true as const,
      baseline: stubCapacityBaseline({ source: request.source, currentSku: request.sku }),
    }));
    const hook = await ready(services({ readLoad }));
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.advisor.loadSource.source).toBe('fuam'));

    // The dialog read the other source: the load it set stands in for the flow's own until it is read again.
    const flat = { ...hook.result.current.scenario.baseline, hourlyPct: Array.from({ length: 24 }, () => 11), avgPct: 11, peakPct: 11 };
    act(() => {
      hook.result.current.applyScenario({ ...hook.result.current.scenario, baseline: flat });
      hook.result.current.advisor.noteImportedLoad(flat, { source: 'capacity-metrics', stale: false });
      hook.result.current.flow.noteImported({ source: 'capacity-metrics', stale: false, sparse: true, windowDays: 7 });
    });
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'load')?.text).toBe('Read from the Capacity Metrics app over 7 days, but it has gaps.');

    act(() => hook.result.current.flow.setMode('typical'));
    expect(hook.result.current.scenario.baseline.hourlyPct[0]).toBe(11);

    act(() => hook.result.current.flow.rereadLoad());
    expect(hook.result.current.flow.imported).toBeNull();
    await waitFor(() => expect(hook.result.current.scenario.baseline.hourlyPct[0]).not.toBe(11));
    expect(hook.result.current.flow.confidence.factors.find((f) => f.key === 'load')?.text).toMatch(/^Read from FUAM over 14 days/);
  });

  it('is forgotten when the chosen models move to another capacity', async () => {
    const hook = await ready(services());
    act(() => hook.result.current.flow.select(SALES));
    await waitFor(() => expect(hook.result.current.flow.load.status).toBe('ready'));
    act(() => hook.result.current.flow.noteImported({ source: 'fuam', stale: false, sparse: false, windowDays: 14 }));
    expect(hook.result.current.flow.imported).not.toBeNull();

    act(() => hook.result.current.flow.deselect(SALES.id));
    expect(hook.result.current.flow.imported).toBeNull();
  });
});
