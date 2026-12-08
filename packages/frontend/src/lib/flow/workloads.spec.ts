import { describe, expect, it } from 'vitest';

import { daxMean } from '@/lib/planner/dax-cost';
import { STARTER_PROFILE_ID, costIssues, daxCostKnown, defaultScenario, scenarioIssues } from '@/lib/planner/scenario';
import type { Scenario } from '@/lib/planner/types';
import { costedProfile, costedScenario } from '@/test/costed';

import {
  agentCostOf,
  isModelWorkload,
  modelProfileId,
  modelWorkloadId,
  withAgentCost,
  withHandStarter,
  withModelProfile,
  withModelWorkloads,
} from './workloads';

const A = { id: 'AAAAAAAA-0000-0000-0000-00000000000A', name: 'Sales' };
const B = { id: 'bbbbbbbb-0000-0000-0000-00000000000b', name: 'Finance' };
const base = { ...costedProfile({ queriesPerQuestion: 2, daxCuMedian: 1, daxCuP95: 10, agentCuSeconds: 1500 }), id: 'ignored', name: 'ignored' };

describe('withModelWorkloads', () => {
  it('replaces the starter workload with one workload per chosen model, each with no users yet and its own cost', () => {
    const next = withModelWorkloads(defaultScenario(), [A, B], base);
    expect(next.workloads.map((w) => [w.id, w.name, w.dailyActiveUsers, w.questionsPerUserPerDay, w.profileId])).toEqual([
      [modelWorkloadId(A.id), 'Sales', 0, 0, modelProfileId(A.id)],
      [modelWorkloadId(B.id), 'Finance', 0, 0, modelProfileId(B.id)],
    ]);
    expect(next.profiles.map((p) => p.id)).toEqual([modelProfileId(A.id), modelProfileId(B.id)]);
    expect(next.profiles[0]).toMatchObject({ kind: 'parametric', name: 'Sales', agentCuSeconds: base.agentCuSeconds });
    expect(scenarioIssues(next)).toEqual([]);
  });

  it('counts the DAX queries of a model and not the data agent’s tokens, until the admin asks for them', () => {
    const next = withModelWorkloads(defaultScenario(), [A], base);
    expect(next.workloads[0]).toMatchObject({ daxOnThisCapacity: true, agentOnThisCapacity: false });
    expect(agentCostOf(next)).toEqual({ counted: false, cuSeconds: base.agentCuSeconds, onDemand: false });
  });

  it('gives a model added later the same choice about the data agent, with the same cost per question', () => {
    const first = withModelWorkloads(defaultScenario(), [A], base);
    const counted = withAgentCost(first, { counted: true, cuSeconds: 4389 });
    const next = withModelWorkloads(counted, [A, B], base);
    expect(next.workloads.map((w) => w.agentOnThisCapacity)).toEqual([true, true]);
    expect(next.profiles.find((p) => p.id === modelProfileId(B.id))).toMatchObject({ agentCuSeconds: 4389 });
    expect(agentCostOf(next)).toEqual({ counted: true, cuSeconds: 4389, onDemand: false });
  });

  it('writes ids in lower case, so the same model is the same workload whatever the letter case', () => {
    expect(modelWorkloadId('ABC')).toBe('wl-model-abc');
    expect(modelProfileId('ABC')).toBe('profile-model-abc');
    expect(isModelWorkload({ id: modelWorkloadId('x') })).toBe(true);
    expect(isModelWorkload({ id: 'other' })).toBe(false);
  });

  it('keeps what the admin entered for a model that stays chosen, and adds the new one', () => {
    const first = withModelWorkloads(defaultScenario(), [A], base);
    const typed: Scenario = {
      ...first,
      workloads: first.workloads.map((w) => ({ ...w, dailyActiveUsers: 150, questionsPerUserPerDay: 6, name: 'Renamed by hand' })),
      profiles: first.profiles.map((p) => (p.kind === 'parametric' ? { ...p, agentCuSeconds: 4389 } : p)),
    };
    const next = withModelWorkloads(typed, [A, B], base);
    expect(next.workloads[0]).toMatchObject({ id: modelWorkloadId(A.id), name: 'Sales', dailyActiveUsers: 150, questionsPerUserPerDay: 6 });
    expect(next.workloads[1]).toMatchObject({ id: modelWorkloadId(B.id), dailyActiveUsers: 0 });
    expect(next.profiles.find((p) => p.id === modelProfileId(A.id))).toMatchObject({ agentCuSeconds: 4389 });
  });

  it('drops the workload and the cost of a model that is no longer chosen', () => {
    const both = withModelWorkloads(defaultScenario(), [A, B], base);
    const next = withModelWorkloads(both, [B], base);
    expect(next.workloads.map((w) => w.id)).toEqual([modelWorkloadId(B.id)]);
    expect(next.profiles.map((p) => p.id)).toEqual([modelProfileId(B.id)]);
  });

  it('brings the starter workload back when no model is left', () => {
    const next = withModelWorkloads(withModelWorkloads(defaultScenario(), [A], base), [], base);
    expect(next.workloads).toHaveLength(1);
    expect(next.workloads[0]).toMatchObject({ name: 'Data agent on a semantic model', dailyActiveUsers: 200, questionsPerUserPerDay: 8, profileId: STARTER_PROFILE_ID });
    expect(next.profiles.map((p) => p.id)).toEqual([STARTER_PROFILE_ID]);
    expect(scenarioIssues(next)).toEqual([]);
  });

  it('leaves a workload the admin added by hand alone, and keeps a starter workload that was edited', () => {
    const s = defaultScenario();
    const edited: Scenario = { ...s, workloads: s.workloads.map((w) => ({ ...w, name: 'My own workload', dailyActiveUsers: 40 })) };
    const next = withModelWorkloads(edited, [A], base);
    expect(next.workloads.map((w) => w.name)).toEqual(['Sales', 'My own workload']);
    expect(next.profiles.map((p) => p.id)).toEqual([STARTER_PROFILE_ID, modelProfileId(A.id)]);
    const back = withModelWorkloads(next, [], base);
    expect(back.workloads.map((w) => w.name)).toEqual(['My own workload']);
  });

  it('keeps other cost profiles, such as a pilot the admin imported', () => {
    const s = defaultScenario();
    const pilot = { kind: 'empirical' as const, id: 'pilot', name: 'Pilot', samples: [{ queries: 3, daxCuSeconds: 4, aiCuSeconds: 500 }] };
    const next = withModelWorkloads({ ...s, profiles: [...s.profiles, pilot] }, [A], base);
    expect(next.profiles.map((p) => p.id)).toContain('pilot');
  });

  it('is stable: doing it twice changes nothing', () => {
    const once = withModelWorkloads(defaultScenario(), [A, B], base);
    expect(withModelWorkloads(once, [A, B], base)).toEqual(once);
  });

  it('leaves the model workloads of a plan loaded from a file alone when the flow did not make them', () => {
    const saved = withModelWorkloads(defaultScenario(), [A], base);
    const typed: Scenario = { ...saved, workloads: saved.workloads.map((w) => ({ ...w, dailyActiveUsers: 150, questionsPerUserPerDay: 6 })) };
    const owned = new Set([B.id.toLowerCase()]);
    const next = withModelWorkloads(typed, [B], base, owned);
    expect(next.workloads.map((w) => [w.id, w.dailyActiveUsers])).toEqual([
      [modelWorkloadId(B.id), 0],
      [modelWorkloadId(A.id), 150],
    ]);
    expect(next.profiles.map((p) => p.id).sort()).toEqual([modelProfileId(A.id), modelProfileId(B.id)].sort());
    expect(scenarioIssues(next)).toEqual([]);
  });

  it('drops a model the flow made workloads for when it is no longer chosen, and keeps a cost another workload still uses', () => {
    const both = withModelWorkloads(defaultScenario(), [A, B], base);
    const owned = new Set([A.id.toLowerCase(), B.id.toLowerCase()]);
    expect(withModelWorkloads(both, [B], base, owned).workloads.map((w) => w.id)).toEqual([modelWorkloadId(B.id)]);

    const shared: Scenario = {
      ...both,
      workloads: both.workloads.map((w) => (w.id === modelWorkloadId(B.id) ? { ...w, profileId: modelProfileId(A.id) } : w)),
    };
    const kept = withModelWorkloads(shared, [B], base, owned);
    expect(kept.profiles.map((p) => p.id)).toContain(modelProfileId(A.id));
    expect(scenarioIssues(kept)).toEqual([]);
  });
});

describe('the data agent’s own cost in the plan', () => {
  it('counts for every workload at once, with the CU seconds of a question set on every cost of the starter kind', () => {
    const chosen = withModelWorkloads(defaultScenario(), [A, B], base);
    const next = withAgentCost(chosen, { counted: true, cuSeconds: 4389 });
    expect(next.workloads.every((w) => w.mode === 'data-agent' && w.agentOnThisCapacity)).toBe(true);
    expect(next.profiles.every((p) => p.kind === 'parametric' && p.agentCuSeconds === 4389)).toBe(true);
    expect(agentCostOf(next)).toEqual({ counted: true, cuSeconds: 4389, onDemand: false });
    expect(agentCostOf(withAgentCost(next, { counted: false }))).toEqual({ counted: false, cuSeconds: 4389, onDemand: false });
  });

  it('changes only what was asked: the choice, or the number', () => {
    const chosen = withModelWorkloads(defaultScenario(), [A], base);
    expect(withAgentCost(chosen, {})).toEqual(chosen);
    const number = withAgentCost(chosen, { cuSeconds: 900 });
    expect(number.workloads).toEqual(chosen.workloads);
    expect(agentCostOf(number)).toEqual({ counted: false, cuSeconds: 900, onDemand: false });
  });

  it('counts a workload of the external skill kind only once the admin says it has a data agent', () => {
    const s = defaultScenario();
    const skill: Scenario = { ...s, workloads: s.workloads.map((w) => ({ ...w, mode: 'external-skill', agentOnThisCapacity: false })) };
    expect(agentCostOf(skill).counted).toBe(false);
    expect(withAgentCost(skill, { counted: true }).workloads[0]).toMatchObject({ mode: 'data-agent', agentOnThisCapacity: true });
  });

  it('has no number for a pilot’s measured questions', () => {
    const s = defaultScenario();
    const pilot = { kind: 'empirical' as const, id: 'pilot', name: 'Pilot', samples: [{ queries: 3, daxCuSeconds: 4, aiCuSeconds: 500 }] };
    const measured: Scenario = { ...s, profiles: [pilot], workloads: s.workloads.map((w) => ({ ...w, profileId: 'pilot' })) };
    expect(agentCostOf(measured)).toEqual({ counted: true, cuSeconds: null, onDemand: false });
  });
});

describe('withHandStarter', () => {
  it('empties the cost of the plan for the admin to fill in: no cost of a query, no data agent tokens', () => {
    const next = withHandStarter(costedScenario());
    expect(next.workloads.every((w) => !w.agentOnThisCapacity && w.daxOnThisCapacity)).toBe(true);
    const profile = next.profiles[0];
    expect(profile.kind === 'parametric' && daxMean(profile.daxCuMedian, profile.daxCuP95)).toBe(0);
    expect(profile).toMatchObject({ id: STARTER_PROFILE_ID, name: 'Not measured yet', queriesPerQuestion: 3, agentCuSeconds: 0 });
    expect(daxCostKnown(profile)).toBe(false);
    // The plan can be simulated, it only stays a preview until a cost is typed.
    expect(scenarioIssues(next)).toEqual([]);
    expect(costIssues(next)).toEqual(['The cost of a query on "Data agent on a semantic model" is not measured yet.']);
  });

  it('has nothing to empty in the plan the app starts with: it already holds no cost', () => {
    expect(withHandStarter(defaultScenario()).profiles).toEqual(defaultScenario().profiles);
  });
});

describe('withModelProfile', () => {
  const pilot = { kind: 'empirical' as const, id: 'pilot', name: 'Pilot', samples: [{ queries: 3, daxCuSeconds: 4, aiCuSeconds: 500 }] };

  it('gives a model’s workload its own cost back after a pilot’s measured questions took its place', () => {
    const chosen = withModelWorkloads(defaultScenario(), [A], base);
    const afterPilot: Scenario = {
      ...chosen,
      profiles: [pilot],
      workloads: chosen.workloads.map((w) => ({ ...w, profileId: 'pilot' })),
    };
    const next = withModelProfile(afterPilot, A, { ...base, agentCuSeconds: 4389 });
    expect(next.workloads[0].profileId).toBe(modelProfileId(A.id));
    expect(next.profiles.find((p) => p.id === modelProfileId(A.id))).toMatchObject({ kind: 'parametric', name: 'Sales', agentCuSeconds: 4389 });
    expect(scenarioIssues(next)).toEqual([]);
  });

  it('changes nothing for a model that is on its own cost already, or has no workload', () => {
    const chosen = withModelWorkloads(defaultScenario(), [A], base);
    expect(withModelProfile(chosen, A, base)).toEqual(chosen);
    expect(withModelProfile(chosen, B, base)).toBe(chosen);
  });
});
