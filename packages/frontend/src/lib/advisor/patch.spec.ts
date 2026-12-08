import { describe, expect, it } from 'vitest';

import { averagePct, presetHourly } from '@/lib/planner/baseline';
import { daxFromMean, daxMean } from '@/lib/planner/dax-cost';
import { defaultWorkload, parseScenario, serializeScenario } from '@/lib/planner/scenario';
import type { Baseline, EmpiricalProfile, Scenario } from '@/lib/planner/types';
// The app starts with no cost per question, so these specs start from a plan that has one (see test/costed.ts).
import { costedScenario as defaultScenario } from '@/test/costed';

import type { ScenarioPatch } from './contracts';
import { applyScenarioPatch } from './patch';

/** A plan whose cost per question is set here (invented figures), so these tests say nothing about what the planner starts with. */
const base = (): Scenario => {
  const scenario = defaultScenario();
  scenario.profiles = scenario.profiles.map((p) =>
    p.kind === 'parametric' ? { ...p, name: 'Finance questions', queriesPerQuestion: 3, ...daxFromMean(4), agentCuSeconds: 1_200 } : p
  );
  return scenario;
};

function patchOf(partial: Partial<ScenarioPatch>): ScenarioPatch {
  return { title: 'Test change', rationale: 'Because.', evidenceLevel: 'L0', ...partial };
}

function apply(scenario: Scenario, partial: Partial<ScenarioPatch>, importedLoad: Baseline | null = null) {
  return applyScenarioPatch(scenario, patchOf(partial), { importedLoad });
}

function ok(result: ReturnType<typeof apply>) {
  if (!result.ok) throw new Error(`expected ok, got: ${result.reason}`);
  if (result.unchanged) throw new Error('expected a change, got a patch that changes nothing');
  return result;
}

function reason(result: ReturnType<typeof apply>): string {
  if (result.ok) throw new Error('expected a refusal');
  return result.reason;
}

/** A patch that changes nothing is not a refusal: the plan already has what it asks for, and it comes back as it was. */
function unchanged(scenario: Scenario, result: ReturnType<typeof apply>) {
  if (!result.ok) throw new Error(`expected a patch that changes nothing, got a refusal: ${result.reason}`);
  expect(result).toEqual({ ok: true, unchanged: true, scenario, changes: [] });
  expect(result.scenario).toBe(scenario);
}

const imported: Baseline = {
  currentSku: 'F16',
  preset: 'custom',
  avgPct: 41.3,
  peakPct: 72.5,
  hourlyPct: Array.from({ length: 24 }, (_, h) => (h >= 8 && h < 18 ? 72.5 : 10)),
  growthPct: 0,
};

const measured: EmpiricalProfile = {
  kind: 'empirical',
  id: 'pilot',
  name: 'Pilot',
  samples: Array.from({ length: 40 }, () => ({ queries: 3, daxCuSeconds: 6, aiCuSeconds: 500 })),
};

describe('applyScenarioPatch: existing load', () => {
  it('regenerates the hourly curve from average and peak like the Capacity section does', () => {
    const scenario = base();
    const result = ok(apply(scenario, { baseline: { avgPct: 40, peakPct: 72 } }));
    expect(result.scenario.baseline.hourlyPct).toEqual(presetHourly('business', 40, 72));
    expect(result.scenario.baseline.avgPct).toBe(40);
    expect(result.scenario.baseline.peakPct).toBe(72);
    expect(result.scenario.baseline.preset).toBe('business');
    expect(result.changes).toEqual(['Existing load average: 35% → 40%', 'Existing load peak: 60% → 72%']);
  });

  it('keeps the average and peak consistent when only one of them is sent', () => {
    const lower = ok(apply(base(), { baseline: { peakPct: 30 } }));
    expect(lower.scenario.baseline.avgPct).toBe(30);
    expect(lower.scenario.baseline.peakPct).toBe(30);

    const higher = ok(apply(base(), { baseline: { avgPct: 70 } }));
    expect(higher.scenario.baseline.peakPct).toBe(70);
  });

  it('refuses an average above the peak', () => {
    expect(reason(apply(base(), { baseline: { avgPct: 80, peakPct: 60 } }))).toMatch(/average cannot exceed the peak/);
  });

  it('takes an hourly curve as it is, as a custom shape, and derives the average and peak', () => {
    const hourlyPct = Array.from({ length: 24 }, (_, h) => (h === 12 ? 90 : 20));
    const result = ok(apply(base(), { baseline: { hourlyPct } }));
    expect(result.scenario.baseline.preset).toBe('custom');
    expect(result.scenario.baseline.hourlyPct).toEqual(hourlyPct);
    expect(result.scenario.baseline.peakPct).toBe(90);
    expect(result.scenario.baseline.avgPct).toBeCloseTo(averagePct(hourlyPct), 1);
    expect(result.changes).toContain('Existing load shape: business hours → custom hours');
    expect(result.changes).toContain('Hourly load curve: replaced (24 values)');
  });

  it('scales a custom curve and keeps its shape when only the peak is sent', () => {
    const scenario = { ...base(), baseline: { ...imported } };
    const result = ok(apply(scenario, { baseline: { peakPct: 36.25 } }));
    expect(result.scenario.baseline.preset).toBe('custom');
    expect(result.scenario.baseline.peakPct).toBeCloseTo(36.3, 1);
    expect(result.scenario.baseline.hourlyPct[0]).toBeCloseTo(5, 1);
    expect(result.scenario.baseline.hourlyPct[12]).toBeCloseTo(36.3, 1);
  });

  it('uses a business-hours shape when both values are sent for a custom curve or a new capacity', () => {
    const custom = ok(apply({ ...base(), baseline: { ...imported } }, { baseline: { avgPct: 30, peakPct: 50 } }));
    expect(custom.scenario.baseline.preset).toBe('business');
    expect(custom.changes).toContain('Existing load shape: custom hours → business hours');

    const dedicated = base();
    dedicated.baseline = { ...dedicated.baseline, preset: 'none', hourlyPct: Array<number>(24).fill(0) };
    const fromNew = ok(apply(dedicated, { baseline: { avgPct: 20, peakPct: 45 } }));
    expect(fromNew.scenario.baseline.preset).toBe('business');
    expect(fromNew.scenario.baseline.hourlyPct).toEqual(presetHourly('business', 20, 45));
  });

  it('does not claim a change when a flat load only gets a peak above its average', () => {
    const flat = base();
    flat.baseline = { ...flat.baseline, preset: 'flat', hourlyPct: presetHourly('flat', 35, 60) };
    unchanged(flat, apply(flat, { baseline: { peakPct: 90 } }));
  });

  it('changes the capacity size and the growth', () => {
    const result = ok(apply(base(), { baseline: { currentSku: 'F128', growthPct: 15 } }));
    expect(result.scenario.baseline.currentSku).toBe('F128');
    expect(result.scenario.baseline.growthPct).toBe(15);
    expect(result.changes).toEqual(['Current capacity: F64 → F128', 'Growth of existing load: 0% → 15%']);
  });

  it('replaces the load with the one that was read, keeping the growth', () => {
    const scenario = { ...base(), baseline: { ...base().baseline, growthPct: 10 } };
    const result = ok(apply(scenario, { baseline: { useImportedLoad: true } }, imported));
    expect(result.scenario.baseline).toMatchObject({ currentSku: 'F16', preset: 'custom', growthPct: 10 });
    expect(result.scenario.baseline.hourlyPct).toEqual(imported.hourlyPct);
    expect(result.changes).toEqual(
      expect.arrayContaining([
        'Current capacity: F64 → F16',
        'Existing load peak: 60% → 72.5%',
        'Hourly load curve: replaced (24 values)',
      ])
    );
  });

  it('refuses the imported load when nothing was read or when it is mixed with other fields', () => {
    expect(reason(apply(base(), { baseline: { useImportedLoad: true } }, null))).toBe(
      'No capacity load has been read yet. Call get_capacity_baseline first.'
    );
    expect(reason(apply(base(), { baseline: { useImportedLoad: true, growthPct: 5 } }, imported))).toMatch(
      /cannot be combined/
    );
  });

  it('ignores useImportedLoad: false', () => {
    const scenario = base();
    unchanged(scenario, apply(scenario, { baseline: { useImportedLoad: false } }, imported));
  });

  it('has nothing to change when the load that was read is the load the plan already holds', () => {
    const scenario = { ...base(), baseline: { ...imported } };
    unchanged(scenario, apply(scenario, { baseline: { useImportedLoad: true } }, imported));
  });
});

describe('applyScenarioPatch: workload', () => {
  it('changes the first workload when no id is sent, with plain change lines', () => {
    const result = ok(apply(base(), { workload: { dailyActiveUsers: 500, questionsPerUserPerDay: 12 } }));
    expect(result.scenario.workloads[0]).toMatchObject({ dailyActiveUsers: 500, questionsPerUserPerDay: 12 });
    expect(result.changes).toEqual(['Daily active users: 200 → 500', 'Questions per user per day: 8 → 12']);
  });

  it('targets a workload by id and names it in the change lines when there are several', () => {
    const scenario = base();
    const second = { ...defaultWorkload(), name: 'Sales agent' };
    scenario.workloads = [...scenario.workloads, second];
    const result = ok(apply(scenario, { workload: { id: second.id, dailyActiveUsers: 50 } }));
    expect(result.scenario.workloads[0].dailyActiveUsers).toBe(200);
    expect(result.scenario.workloads[1].dailyActiveUsers).toBe(50);
    expect(result.changes).toEqual(['Sales agent: Daily active users: 200 → 50']);
  });

  it('refuses an unknown workload id and a plan without workloads', () => {
    expect(reason(apply(base(), { workload: { id: 'nope', dailyActiveUsers: 5 } }))).toMatch(/No workload with id "nope"/);
    const empty = { ...base(), workloads: [] };
    expect(reason(apply(empty, { workload: { dailyActiveUsers: 5 } }))).toBe('The plan has no workload to change.');
  });

  it('renames, switches the mode and the capacity flags', () => {
    const result = ok(
      apply(base(), {
        workload: { name: '  HR skill  ', mode: 'external-skill', daxOnThisCapacity: false, agentOnThisCapacity: false },
      })
    );
    expect(result.scenario.workloads[0]).toMatchObject({
      name: 'HR skill',
      mode: 'external-skill',
      daxOnThisCapacity: false,
      agentOnThisCapacity: false,
    });
    expect(result.changes).toEqual([
      'Workload name: "Data agent on a semantic model" → "HR skill"',
      'Question answering through: Fabric data agent → Fabric IQ skill',
      'DAX counted on this capacity: yes → no',
      'Data agent counted on this capacity: yes → no',
    ]);
  });

  it('takes where the agent is billed away when it stops being counted, so counting it again starts on the capacity', () => {
    const onDemand = { ...base(), workloads: base().workloads.map((w) => ({ ...w, agentOnDemand: true })) };
    const stopped = ok(apply(onDemand, { workload: { agentOnThisCapacity: false } }));
    expect(stopped.scenario.workloads[0]).not.toHaveProperty('agentOnDemand');
    const again = ok(apply(stopped.scenario, { workload: { agentOnThisCapacity: true } }));
    expect(again.scenario.workloads[0]).not.toHaveProperty('agentOnDemand');
    // Another change leaves it where it was.
    expect(ok(apply(onDemand, { workload: { dailyActiveUsers: 7 } })).scenario.workloads[0]).toMatchObject({ agentOnDemand: true });
  });

  it('refuses an empty name and clamps users to the planner limit', () => {
    expect(reason(apply(base(), { workload: { name: '   ' } }))).toBe('The workload name must not be empty.');
    const huge = ok(apply(base(), { workload: { dailyActiveUsers: 1_000_000, questionsPerUserPerDay: 1 } }));
    expect(huge.scenario.workloads[0].dailyActiveUsers).toBe(1_000_000);
  });

  it('refuses a change that would make the forecast impossible, but not an existing problem', () => {
    expect(reason(apply(base(), { workload: { dailyActiveUsers: 1_000_000, questionsPerUserPerDay: 5 } }))).toMatch(
      /questions a day/
    );

    const broken = { ...base(), workloads: [{ ...defaultWorkload('gone'), id: 'w1' }] };
    const fixed = ok(apply(broken, { policy: { ceilingPct: 70 } }));
    expect(fixed.scenario.policy.ceilingPct).toBe(70);
  });
});

describe('applyScenarioPatch: cost per question', () => {
  /** What a query costs on average in the plan the tests start from. */
  const startingMean = (scenario: Scenario) => {
    const profile = scenario.profiles[0];
    return profile.kind === 'parametric' ? daxMean(profile.daxCuMedian, profile.daxCuP95) : Number.NaN;
  };

  it('sets the average cost of a query, which is what the forecast adds up', () => {
    const scenario = base();
    const result = ok(apply(scenario, { cost: { daxCuAverage: 0.4 } }));
    const profile = result.scenario.profiles[0];
    expect(profile).toMatchObject({ kind: 'parametric', id: scenario.profiles[0].id, queriesPerQuestion: 3 });
    expect(profile.kind === 'parametric' && daxMean(profile.daxCuMedian, profile.daxCuP95)).toBeCloseTo(0.4, 5);
    expect(profile.kind === 'parametric' && profile.daxCuP95).toBeCloseTo((profile.kind === 'parametric' ? profile.daxCuMedian : 0) * 10, 5);
    expect(result.changes).toEqual(['Cost of a query: 4 → 0.4 CU-s']);
  });

  it('sets the average and the queries a question runs together', () => {
    const result = ok(apply(base(), { cost: { daxCuAverage: 2, queriesPerQuestion: 4, agentCuSeconds: 900 } }));
    expect(result.changes).toEqual([
      'Cost of a query: 4 → 2 CU-s',
      'DAX queries per question: 3 → 4',
      'Data agent per question: 1,200 CU-s → 900 CU-s',
    ]);
  });

  it('shows a cheap query with enough digits not to read as zero', () => {
    const result = ok(apply(base(), { cost: { daxCuAverage: 0.0123 } }));
    expect(result.changes).toEqual(['Cost of a query: 4 → 0.0123 CU-s']);
  });

  it('keeps a name the admin typed', () => {
    const scenario = base();
    scenario.profiles = [{ ...scenario.profiles[0], name: 'Sales questions' }];
    const result = ok(apply(scenario, { cost: { daxCuAverage: 3 } }));
    expect(result.scenario.profiles[0].name).toBe('Sales questions');
  });

  it('gives the workload its own copy when its profile is shared', () => {
    const scenario = base();
    const second = { ...defaultWorkload(scenario.profiles[0].id), name: 'Sales agent' };
    scenario.workloads = [...scenario.workloads, second];

    const result = ok(apply(scenario, { workload: { id: second.id }, cost: { daxCuAverage: 3 } }));
    expect(result.scenario.profiles).toHaveLength(2);
    expect(result.scenario.profiles[0]).toBe(scenario.profiles[0]);
    const copy = result.scenario.profiles[1];
    expect(copy.id).not.toBe(scenario.profiles[0].id);
    expect(copy.kind === 'parametric' && daxMean(copy.daxCuMedian, copy.daxCuP95)).toBeCloseTo(3, 5);
    expect(result.scenario.workloads[0].profileId).toBe(scenario.profiles[0].id);
    expect(result.scenario.workloads[1].profileId).toBe(copy.id);
    expect(result.changes[0]).toBe('Sales agent: Cost of a query: 4 → 3 CU-s');
  });

  it('does not touch measured pilot data', () => {
    const scenario = base();
    scenario.profiles = [measured];
    scenario.workloads = [{ ...scenario.workloads[0], profileId: measured.id }];
    expect(reason(apply(scenario, { cost: { daxCuAverage: 3 } }))).toMatch(/measured pilot data from a saved scenario; the advisor does not overwrite it/);
    // Changing the number of users of such a workload is fine.
    expect(ok(apply(scenario, { workload: { dailyActiveUsers: 10 } })).scenario.profiles[0]).toBe(measured);
  });

  it('reports a missing profile', () => {
    const scenario = base();
    scenario.workloads = [{ ...scenario.workloads[0], profileId: 'gone' }];
    expect(reason(apply(scenario, { cost: { daxCuAverage: 1 } }))).toMatch(/no longer exists/);
  });

  it('does not clone or change anything when the average is already in use', () => {
    const scenario = base();
    const second = { ...defaultWorkload(scenario.profiles[0].id) };
    scenario.workloads = [...scenario.workloads, second];
    expect(startingMean(scenario)).toBeCloseTo(4, 4);
    unchanged(scenario, apply(scenario, { workload: { id: second.id }, cost: { daxCuAverage: 4 } }));
  });
});

describe('applyScenarioPatch: usage and policy', () => {
  it('changes the usage pattern with readable lines', () => {
    const result = ok(
      apply(base(), {
        usage: { startHour: 7, endHour: 19, peakHour: 11, peakSharePct: 25, questionsPerSession: 6, thinkTimeSeconds: 30, dailyVolumeCvPct: 20 },
      })
    );
    expect(result.scenario.usage).toMatchObject({ startHour: 7, endHour: 19, peakHour: 11, peakSharePct: 25 });
    expect(result.changes).toEqual([
      'First hour: 08:00 → 07:00',
      'Last hour: 18:00 → 19:00',
      'Peak hour of questions: 10:00 → 11:00',
      'Share of sessions in the peak hour: 18% → 25%',
      'Questions per session: 4 → 6',
      'Time between questions: 45 s → 30 s',
      'Day-to-day variation: 15% → 20%',
    ]);
  });

  it('refuses a window that ends before it starts', () => {
    expect(reason(apply(base(), { usage: { startHour: 20 } }))).toMatch(/must be after the first hour/);
    expect(reason(apply(base(), { usage: { endHour: 6 } }))).toMatch(/must be after the first hour/);
  });

  it('refuses a peak hour outside the window, also when the window moves', () => {
    expect(reason(apply(base(), { usage: { peakHour: 22 } }))).toMatch(/outside the usage window 08:00–18:00/);
    expect(reason(apply(base(), { usage: { startHour: 12 } }))).toMatch(/peak hour of questions/);
    expect(ok(apply(base(), { usage: { startHour: 12, peakHour: 13 } })).scenario.usage.peakHour).toBe(13);
  });

  it('does not judge an existing overnight window when the patch leaves the window alone', () => {
    const scenario = base();
    scenario.usage = { ...scenario.usage, startHour: 22, endHour: 6, peakHour: 23 };
    expect(ok(apply(scenario, { usage: { thinkTimeSeconds: 20 } })).scenario.usage.thinkTimeSeconds).toBe(20);
    expect(ok(apply(scenario, { usage: { peakHour: 2 } })).scenario.usage.peakHour).toBe(2);
  });

  it('changes the sizing policy', () => {
    const result = ok(apply(base(), { policy: { ceilingPct: 70, percentile: 0.99 } }));
    expect(result.scenario.policy).toMatchObject({ ceilingPct: 70, percentile: 0.99, aiMarginPct: 25, runs: 100, seed: 2026 });
    expect(result.changes).toEqual(['Peak utilization ceiling: 80% → 70%', 'Busy day of the AI traffic: P95 → P99']);
  });

  it('sets the margin on the AI’s CU-seconds, rounded and kept within 0 and 200', () => {
    expect(ok(apply(base(), { policy: { aiMarginPct: 40 } })).changes).toEqual(['Margin on the AI’s CU-seconds: 25% → 40%']);
    expect(ok(apply(base(), { policy: { aiMarginPct: 12.6 } })).scenario.policy.aiMarginPct).toBe(13);
    expect(ok(apply(base(), { policy: { aiMarginPct: 0 } })).scenario.policy.aiMarginPct).toBe(0);
    expect(ok(apply(base(), { policy: { aiMarginPct: 200 } })).scenario.policy.aiMarginPct).toBe(200);
    const scenario = base();
    unchanged(scenario, apply(scenario, { policy: { aiMarginPct: 25 } }));
  });
});

describe('applyScenarioPatch: whole patches', () => {
  it('reports a patch that changes nothing as nothing to do, not as a refusal, and hands the plan back as it was', () => {
    const scenario = base();
    unchanged(scenario, apply(scenario, {}));
    unchanged(scenario, apply(scenario, { workload: {}, cost: {}, usage: {}, policy: {}, baseline: {} }));
    unchanged(scenario, apply(scenario, { workload: { dailyActiveUsers: 200 }, policy: { ceilingPct: 80 } }));
    unchanged(scenario, apply(scenario, { policy: { aiMarginPct: 25 } }));
  });

  it('still refuses what cannot be applied, and a part that changes something makes the whole patch a change', () => {
    expect(reason(apply(base(), { workload: { id: 'nope', dailyActiveUsers: 5 } }))).toMatch(/No workload with id "nope"/);
    expect(ok(apply(base(), { workload: { dailyActiveUsers: 200 }, policy: { ceilingPct: 70 } })).changes).toEqual([
      'Peak utilization ceiling: 80% → 70%',
    ]);
  });

  it('keeps the parts it did not change, so the planner does not simulate again', () => {
    const scenario = base();
    const result = ok(apply(scenario, { baseline: { avgPct: 50, peakPct: 70 } }));
    expect(result.scenario.workloads).toBe(scenario.workloads);
    expect(result.scenario.profiles).toBe(scenario.profiles);
    expect(result.scenario.usage).toBe(scenario.usage);
    expect(result.scenario.policy).toBe(scenario.policy);
    expect(result.scenario.baseline).not.toBe(scenario.baseline);
  });

  it('does not modify the scenario it was given', () => {
    const scenario = base();
    const copy = structuredClone(scenario);
    ok(apply(scenario, { baseline: { avgPct: 50, peakPct: 70 }, workload: { dailyActiveUsers: 9 }, cost: { daxCuAverage: 3 } }));
    expect(scenario).toEqual(copy);
  });

  it('only returns scenarios the planner would accept unchanged', () => {
    const shared = base();
    shared.workloads = [...shared.workloads, { ...defaultWorkload(shared.profiles[0].id), name: 'Second' }];
    const patches: [Scenario, Partial<ScenarioPatch>][] = [
      [base(), { baseline: { avgPct: 41.37, peakPct: 72.04, growthPct: 12.5 } }],
      [base(), { baseline: { hourlyPct: Array.from({ length: 24 }, (_, h) => h * 3.333) } }],
      [base(), { baseline: { currentSku: 'F2048' } }],
      [base(), { workload: { name: 'x'.repeat(120), dailyActiveUsers: 77, questionsPerUserPerDay: 3.5 } }],
      [base(), { cost: { daxCuAverage: 3.1415, agentCuSeconds: 123.456, queriesPerQuestion: 2.5 } }],
      [base(), { usage: { startHour: 6, endHour: 24, peakHour: 9, peakSharePct: 90, thinkTimeSeconds: 3600 } }],
      [base(), { policy: { ceilingPct: 30, percentile: 0.999, aiMarginPct: 77 } }],
      [shared, { workload: { id: shared.workloads[1].id }, cost: { daxCuAverage: 0.5 } }],
      [{ ...base(), baseline: { ...imported } }, { baseline: { avgPct: 22 } }],
    ];
    for (const [scenario, partial] of patches) {
      const result = ok(apply(scenario, partial));
      const roundTripped = parseScenario(serializeScenario(result.scenario));
      expect(roundTripped.ok && roundTripped.scenario).toEqual(result.scenario);
    }
  });
});
