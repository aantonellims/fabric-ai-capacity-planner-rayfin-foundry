import { describe, expect, it } from 'vitest';

import type { LoadSource } from '@/lib/advisor/tools';
import { daxFromMean } from '@/lib/planner/dax-cost';
import { defaultScenario, withMeasuredProfile } from '@/lib/planner/scenario';
import type { Scenario } from '@/lib/planner/types';

import { ALL_ACKS, NO_ACKS, isStarterScenario, loadSummary, previewMessage, readiness, type FlowAcks } from './readiness';
import { modelWorkloadId } from './workloads';

const MANUAL: LoadSource = { source: 'manual', stale: false };
const READ: LoadSource = { source: 'capacity-metrics', stale: false };

/** The cost of a query a model's history, test queries or the admin gave, and the data agent's tokens the admin typed. */
function withCost(s: Scenario, dax = 2, agent = 2800): Scenario {
  return { ...s, profiles: s.profiles.map((p) => (p.kind === 'parametric' ? { ...p, name: 'Typed', ...daxFromMean(dax), agentCuSeconds: agent } : p)) };
}

function withUsers(users: number, questions: number): Scenario {
  const s = defaultScenario();
  return { ...s, workloads: s.workloads.map((w) => ({ ...w, dailyActiveUsers: users, questionsPerUserPerDay: questions })) };
}

/** A plan with one workload for each chosen model, the way the flow makes it, its cost given. */
function withModels(ids: string[], users: number, questions: number): Scenario {
  const s = withCost(defaultScenario());
  return {
    ...s,
    workloads: ids.map((id) => ({ ...s.workloads[0], id: modelWorkloadId(id), name: id, dailyActiveUsers: users, questionsPerUserPerDay: questions })),
  };
}

function run(
  over: {
    scenario?: Scenario;
    models?: string[];
    unresolved?: boolean;
    load?: LoadSource;
    acks?: FlowAcks;
  } = {}
) {
  return readiness({
    scenario: over.scenario ?? withModels(['m1'], 200, 8),
    models: over.models ?? ['m1'],
    unresolved: over.unresolved,
    load: over.load ?? READ,
    acks: over.acks ?? NO_ACKS,
  });
}

describe('readiness', () => {
  it('has nothing in for the starter plan, so the forecast stays a preview', () => {
    const r = run({ scenario: defaultScenario(), models: [], load: MANUAL });
    expect(r).toEqual({ capacity: false, usage: false, cost: false, ready: false, missing: ['capacity', 'usage', 'cost'] });
  });

  it('is ready when the load was read, the usage was said and the cost was measured', () => {
    expect(run()).toMatchObject({ capacity: true, usage: true, cost: true, ready: true, missing: [] });
  });

  it('counts a new dedicated capacity as the capacity, since there is no load to read', () => {
    const s = withModels(['m1'], 10, 5);
    expect(run({ scenario: { ...s, baseline: { ...s.baseline, preset: 'none' } }, load: MANUAL }).capacity).toBe(true);
  });

  it('does not count a load while a chosen model’s capacity is not known, unless the admin entered it', () => {
    expect(run({ unresolved: true }).capacity).toBe(false);
    expect(run({ unresolved: true, acks: { ...NO_ACKS, capacity: true } }).capacity).toBe(true);
  });

  it('wants users and questions for every workload, and at least one model', () => {
    expect(run({ scenario: withModels(['m1'], 0, 8) }).usage).toBe(false);
    expect(run({ scenario: withModels(['m1'], 200, 0) }).usage).toBe(false);
    expect(run({ models: [] }).usage).toBe(false);
    const s = withModels(['m1'], 200, 8);
    expect(run({ scenario: { ...s, workloads: [] } }).usage).toBe(false);
    expect(run({ scenario: { ...s, workloads: [...s.workloads, { ...s.workloads[0], id: 'two', dailyActiveUsers: 0 }] } }).usage).toBe(false);
  });

  it('wants a workload for every chosen model, so a model removed from the plan by hand is not forgotten', () => {
    const two = withModels(['m1', 'm2'], 200, 8);
    expect(run({ scenario: two, models: ['m1', 'm2'] }).usage).toBe(true);
    expect(run({ scenario: withModels(['m1'], 200, 8), models: ['m1', 'm2'] }).usage).toBe(false);
  });

  it('counts the cost once the plan holds one: from the history, test queries, the admin’s own number or a pilot', () => {
    expect(run({ scenario: withModels(['m1'], 200, 8) }).cost).toBe(true);
    const pilot = withMeasuredProfile(withModels(['m1'], 200, 8), { kind: 'empirical', id: 'pilot', name: 'Pilot', samples: [{ queries: 3, daxCuSeconds: 4, aiCuSeconds: 500 }] }, true);
    expect(run({ scenario: pilot }).cost).toBe(true);
  });

  it('never counts a cost nobody gave, whatever else is known: the planner does not guess one', () => {
    const empty = withModels(['m1'], 200, 8);
    const none = { ...empty, profiles: empty.profiles.map((p) => (p.kind === 'parametric' ? { ...p, ...daxFromMean(0) } : p)) };
    expect(run({ scenario: none }).cost).toBe(false);
    expect(run({ scenario: none }).missing).toEqual(['cost']);
    // The placeholder values of the preview are not a cost either.
    const placeholder = { ...defaultScenario(), workloads: empty.workloads };
    expect(run({ scenario: placeholder }).cost).toBe(false);
  });

  it('wants the data agent’s own cost too, when the plan counts it', () => {
    const s = withModels(['m1'], 200, 8);
    const unset = withCost(s, 2, 0);
    expect(run({ scenario: unset }).cost).toBe(false);
    const notCounted = { ...unset, workloads: unset.workloads.map((w) => ({ ...w, agentOnThisCapacity: false })) };
    expect(run({ scenario: notCounted }).cost).toBe(true);
  });

  it('takes the admin’s word for the load and the usage entered by hand, but not for a cost nobody gave', () => {
    const base = { scenario: defaultScenario(), models: [], load: MANUAL };
    expect(run({ ...base, acks: { ...NO_ACKS, capacity: true } })).toMatchObject({ capacity: true, usage: false, cost: false });
    expect(run({ ...base, acks: { ...NO_ACKS, usage: true } })).toMatchObject({ capacity: false, usage: true, cost: false });
    expect(run({ ...base, acks: ALL_ACKS })).toMatchObject({ capacity: true, usage: true, cost: false, ready: false, missing: ['cost'] });
    // Typed by hand, the cost is in.
    expect(run({ ...base, scenario: withCost(defaultScenario()), acks: ALL_ACKS }).ready).toBe(true);
  });

  it('reads the usage off a plan loaded from a file, whose capacity was taken as entered, and still wants its cost', () => {
    const loaded = { scenario: withCost(withUsers(10, 5)), models: [], load: MANUAL, acks: { capacity: true, cost: true, usage: false } };
    expect(run(loaded).ready).toBe(true);
    expect(run({ ...loaded, scenario: withUsers(0, 0) })).toMatchObject({ usage: false, ready: false, missing: ['usage', 'cost'] });
    expect(run({ ...loaded, scenario: withUsers(10, 5) })).toMatchObject({ usage: true, cost: false, ready: false, missing: ['cost'] });
  });

  it('lists what is missing in the order of the steps', () => {
    const noCost = (s: Scenario): Scenario => ({ ...s, profiles: defaultScenario().profiles });
    expect(run({ load: MANUAL, scenario: noCost(withModels(['m1'], 200, 8)) }).missing).toEqual(['capacity', 'cost']);
    expect(run({ scenario: noCost(withModels(['m1'], 0, 0)) }).missing).toEqual(['usage', 'cost']);
    expect(run({ load: MANUAL, scenario: withModels(['m1'], 0, 0) }).missing).toEqual(['capacity', 'usage']);
  });
});

describe('previewMessage', () => {
  it('asks for a model first when none was chosen', () => {
    expect(previewMessage({ models: 0, byHand: false, missing: ['capacity', 'usage', 'cost'] })).toBe(
      'Choose a semantic model to start. Until then this is a preview of placeholder values, not a recommendation.'
    );
  });

  it('lists what is still missing, in words that point to the step', () => {
    expect(previewMessage({ models: 1, byHand: false, missing: ['usage'] })).toBe(
      'Preview only, not a recommendation yet. Still needed: your expected usage (step 3).'
    );
    expect(previewMessage({ models: 1, byHand: false, missing: ['capacity', 'usage', 'cost'] })).toBe(
      'Preview only, not a recommendation yet. Still needed: the capacity’s load (step 2), your expected usage (step 3) and the cost of a query (step 4).'
    );
    expect(previewMessage({ models: 0, byHand: true, missing: ['usage', 'cost'] })).toBe(
      'Preview only, not a recommendation yet. Still needed: your expected usage (step 3) and the cost of a query (step 4).'
    );
  });
});

describe('loadSummary', () => {
  it('says where a load that was set another way came from, and how big it is', () => {
    const s = defaultScenario();
    expect(loadSummary({ source: 'fuam', stale: true }, s.baseline)).toBe('Load set from FUAM (stale): F64, average 35%, peak 60%.');
    expect(loadSummary({ source: 'capacity-metrics', stale: false }, s.baseline)).toBe('Load set from the Capacity Metrics app: F64, average 35%, peak 60%.');
    expect(loadSummary({ source: 'csv', stale: false }, s.baseline)).toMatch(/^Load set from a CSV file/);
  });

  it('knows a new dedicated capacity, and has nothing to say about numbers typed in', () => {
    const s = defaultScenario();
    expect(loadSummary(MANUAL, { ...s.baseline, preset: 'none' })).toBe('A new dedicated capacity: nothing else runs on it.');
    expect(loadSummary(MANUAL, s.baseline)).toBeNull();
  });
});

describe('isStarterScenario', () => {
  it('recognises the placeholder values although their ids are made up every time', () => {
    expect(isStarterScenario(defaultScenario())).toBe(true);
  });

  it('notices a change anywhere in the plan', () => {
    const base = defaultScenario();
    expect(isStarterScenario({ ...base, baseline: { ...base.baseline, currentSku: 'F8' } })).toBe(false);
    expect(isStarterScenario(withUsers(10, 8))).toBe(false);
    expect(isStarterScenario({ ...base, usage: { ...base.usage, peakHour: 11 } })).toBe(false);
    expect(
      isStarterScenario(
        withMeasuredProfile(base, { kind: 'empirical', id: 'pilot', name: 'Pilot', samples: [{ queries: 3, daxCuSeconds: 4, aiCuSeconds: 500 }] }, true)
      )
    ).toBe(false);
  });
});
