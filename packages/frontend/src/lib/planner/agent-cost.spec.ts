import { describe, expect, it } from 'vitest';

import { agentBasisOf, agentSamplesOf, measuredAgentOf, measuredDaxOf, measuredLine } from './agent-basis';
import { withMeasurementFile, withTypedMeasurement, withoutMeasurement } from './agent-cost';
import { DAX_TAIL, daxFromMean, daxMean } from './dax-cost';
import type { MeasurementFigures } from './measurement';
import { applyValues, compileProfile } from './profiles';
import { Sampler, createUniform } from './rng';
import { DEFAULT_QUERIES_PER_QUESTION, buildSimulationRequest, parseScenario, serializeScenario } from './scenario';
import { simulate } from './simulate';
import type { AgentMeasured, ParametricProfile, Scenario } from './types';
import { agentBasisInPlan, modelProfileId, modelWorkloadId, modelsWithMeasuredDax, withAgentCost } from '@/lib/flow/workloads';
import { costedProfile, costedScenario } from '@/test/costed';

const SAMPLES = [400, 1000, 1250, 60, 1300, 900, 1100, 880, 1500, 700];

/** What a measurement of ten questions of an invented agent comes to (the figures of `figuresOf`). */
function figures(over: Partial<MeasurementFigures> = {}): MeasurementFigures {
  return {
    questions: 10,
    measuredOn: '2026-12-08',
    agentName: 'Contoso orders agent',
    agentCuSeconds: 909,
    agentSamples: SAMPLES,
    precisionPct: 15.06,
    meanBillingRows: 2,
    meanDaxQueries: 1.4,
    daxQueries: 14,
    daxCuSecondsTotal: 10,
    daxCuPerQuery: 10 / 14,
    ...over,
  };
}

const only = (scenario: Scenario) => scenario.profiles[0] as ParametricProfile;

// The specs reach into a saved file by hand, to break one thing at a time.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

describe('loading a measurement into the plan', () => {
  it('sets the agent’s cost per question from the questions, with the questions it was made from and what it rests on', () => {
    const { scenario, notes } = withMeasurementFile(costedScenario(), figures());
    const profile = only(scenario);
    expect(profile.agentCuSeconds).toBeCloseTo(909, 9);
    expect(profile.agentSamples).toEqual(SAMPLES);
    expect(profile.agentBasis).toEqual({
      kind: 'measured',
      entry: 'file',
      cuSeconds: 909,
      questions: 10,
      measuredOn: '2026-12-08',
      method: 'script',
      agentName: 'Contoso orders agent',
      precisionPct: 15.1,
      billingRows: 2,
      dax: { meanQueriesPerQuestion: 1.4, queriesPerQuestion: 1.4, ...daxFromMean(10 / 14) },
    });
    expect(notes).toEqual([]);
  });

  it('makes the DAX queries per question and the cost of a query measured too, when the questions ran any', () => {
    const profile = only(withMeasurementFile(costedScenario(), figures()).scenario);
    expect(profile.queriesPerQuestion).toBe(1.4);
    expect(daxMean(profile.daxCuMedian, profile.daxCuP95)).toBeCloseTo(10 / 14, 5);
    expect(profile.daxCuP95 / profile.daxCuMedian).toBeCloseTo(DAX_TAIL, 3);
    expect(measuredDaxOf(profile)).not.toBeNull();
  });

  it('leaves the DAX as it was when no question ran a query: there is no cost of a query to read from it', () => {
    const before = costedScenario();
    const profile = only(withMeasurementFile(before, figures({ meanDaxQueries: 0, daxQueries: 0, daxCuSecondsTotal: 0, daxCuPerQuery: null })).scenario);
    expect(profile.queriesPerQuestion).toBe(only(before).queriesPerQuestion);
    expect(profile.daxCuMedian).toBe(only(before).daxCuMedian);
    expect(measuredDaxOf(profile)).toBeNull();
    expect(profile.agentBasis).toMatchObject({ kind: 'measured' });
  });

  it('counts at least one query a question, since some questions ran none, and keeps the DAX of a question as measured', () => {
    // 4 queries in 10 questions: 0.4 a question, 10 CU-s of DAX in all, so 1 CU-s of DAX a question.
    const sparse = figures({ meanDaxQueries: 0.4, daxQueries: 4, daxCuSecondsTotal: 10, daxCuPerQuery: 2.5 });
    const { scenario } = withMeasurementFile(costedScenario(), sparse);
    const profile = only(scenario);
    expect(profile.queriesPerQuestion).toBe(1);
    expect(daxMean(profile.daxCuMedian, profile.daxCuP95)).toBeCloseTo(1, 5);
    expect(profile.agentBasis).toMatchObject({ dax: { meanQueriesPerQuestion: 0.4, queriesPerQuestion: 1 } });
  });

  it('changes nothing else of the plan: not the capacity, the load, the usage, the margin, the workloads or their names', () => {
    const before = costedScenario();
    const { scenario } = withMeasurementFile(before, figures());
    expect(scenario.baseline).toEqual(before.baseline);
    expect(scenario.usage).toEqual(before.usage);
    expect(scenario.policy).toEqual(before.policy);
    expect(scenario.workloads).toEqual(before.workloads);
    expect(scenario.profiles).toHaveLength(before.profiles.length);
    expect(only(scenario).id).toBe(only(before).id);
    expect(only(scenario).name).toBe(only(before).name);
  });

  it('replaces a measurement loaded before, whatever it held', () => {
    const first = withMeasurementFile(costedScenario(), figures()).scenario;
    const second = withMeasurementFile(first, figures({ questions: 3, agentCuSeconds: 100, agentSamples: [50, 100, 150], measuredOn: '2026-12-09', agentName: 'Another agent' }));
    const profile = only(second.scenario);
    expect(profile.agentCuSeconds).toBe(100);
    expect(profile.agentSamples).toEqual([50, 100, 150]);
    // The spread is worked out from the questions it holds, not taken from what the figures claim.
    expect(profile.agentBasis).toMatchObject({ questions: 3, measuredOn: '2026-12-09', agentName: 'Another agent', precisionPct: 28.9 });
  });

  it('has no spread to give for one question, or for questions that cost nothing', () => {
    const one = only(withMeasurementFile(costedScenario(), figures({ questions: 1, agentCuSeconds: 100, agentSamples: [100] })).scenario);
    expect(one.agentBasis).not.toHaveProperty('precisionPct');
  });

  it('takes the agent’s cost for every model of the plan, and the DAX only when one model could have given it', () => {
    const two: Scenario = {
      ...costedScenario(),
      profiles: [costedProfile({ id: 'profile-a', name: 'A' }), costedProfile({ id: 'profile-b', name: 'B', daxCuMedian: 5, daxCuP95: 50 })],
      workloads: [
        { ...costedScenario().workloads[0], id: 'wl-a', profileId: 'profile-a' },
        { ...costedScenario().workloads[0], id: 'wl-b', profileId: 'profile-b' },
      ],
    };
    const { scenario, notes } = withMeasurementFile(two, figures());
    for (const profile of scenario.profiles as ParametricProfile[]) {
      expect(profile.agentCuSeconds).toBeCloseTo(909, 9);
      expect(profile.agentBasis).toMatchObject({ kind: 'measured' });
    }
    // Each model keeps the cost of a query it had: the file's queries cannot be told apart by model.
    expect(scenario.profiles[1]).toMatchObject({ daxCuMedian: 5, daxCuP95: 50, queriesPerQuestion: 3 });
    expect(measuredDaxOf(scenario.profiles[0] as ParametricProfile)).toBeNull();
    expect(notes.join(' ')).toMatch(/2 models/);
    expect(notes.join(' ')).toMatch(/cannot be told apart by model/);
  });

  it('leaves the measured questions of a saved pilot alone, and says so', () => {
    const pilot: Scenario = {
      ...costedScenario(),
      profiles: [{ kind: 'empirical', id: 'pilot', name: 'Pilot', samples: [{ queries: 2, daxCuSeconds: 3, aiCuSeconds: 900 }] }],
      workloads: [{ ...costedScenario().workloads[0], profileId: 'pilot' }],
    };
    const { scenario, notes } = withMeasurementFile(pilot, figures());
    expect(scenario).toEqual(pilot);
    expect(notes[0]).toMatch(/pilot/);
  });
});

describe('typing a measured figure', () => {
  const typed = { cuSeconds: 1200, questions: 12, measuredOn: '2026-12-01', method: 'capacity-metrics' as const };

  it('is a measured cost only with how many questions it is the mean of, the day, and what measured it', () => {
    const profile = only(withTypedMeasurement(costedScenario(), typed));
    expect(profile.agentCuSeconds).toBe(1200);
    expect(profile.agentBasis).toEqual({ kind: 'measured', entry: 'typed', cuSeconds: 1200, questions: 12, measuredOn: '2026-12-01', method: 'capacity-metrics' });
    expect(profile.agentSamples).toBeUndefined();
    expect(measuredAgentOf(profile)?.entry).toBe('typed');
  });

  it('replaces what was loaded from a file, the questions it carried included, and leaves the DAX alone', () => {
    const loaded = withMeasurementFile(costedScenario(), figures()).scenario;
    const profile = only(withTypedMeasurement(loaded, typed));
    expect(profile.agentSamples).toBeUndefined();
    expect(profile.agentBasis).not.toHaveProperty('agentName');
    expect(profile.queriesPerQuestion).toBe(1.4);
  });
});

describe('what the measurement rests on', () => {
  it('is the profile’s own figure only while the profile still holds the figure the measurement gave', () => {
    const profile = only(withMeasurementFile(costedScenario(), figures()).scenario);
    expect(agentBasisOf(profile)).toMatchObject({ kind: 'measured' });
    expect(agentBasisOf({ ...profile, agentCuSeconds: 909.4 })).not.toBeNull();
    expect(agentBasisOf({ ...profile, agentCuSeconds: 910 })).toBeNull();
    expect(agentBasisOf({ ...profile, agentCuSeconds: 0 })).toBeNull();
  });

  it('forgets the measurement when the admin or the advisor sets the figure to another number', () => {
    const profile = only(withMeasurementFile(costedScenario(), figures()).scenario);
    const edited = applyValues(profile, { agentCuSeconds: 2000 });
    expect(edited.agentBasis).toBeUndefined();
    expect(edited.agentSamples).toBeUndefined();
    expect(edited.agentCuSeconds).toBe(2000);
    const scenario = withAgentCost(withMeasurementFile(costedScenario(), figures()).scenario, { cuSeconds: 2000 });
    expect(only(scenario).agentBasis).toBeUndefined();
    expect(only(scenario).agentSamples).toBeUndefined();
  });

  it('keeps the measurement of the agent when only the DAX is edited, and stops calling the DAX measured', () => {
    const profile = only(withMeasurementFile(costedScenario(), figures()).scenario);
    const edited = applyValues(profile, { queriesPerQuestion: 4 });
    expect(agentBasisOf(edited)).toMatchObject({ kind: 'measured' });
    expect(measuredDaxOf(edited)).toBeNull();
    expect(measuredDaxOf({ ...profile, ...daxFromMean(3) })).toBeNull();
    expect(measuredDaxOf(profile)).toMatchObject({ meanQueriesPerQuestion: 1.4 });
  });

  it('uses the questions of a file only while they still average what the profile holds', () => {
    const profile = only(withMeasurementFile(costedScenario(), figures()).scenario);
    expect(agentSamplesOf(profile)).toEqual(SAMPLES);
    expect(agentSamplesOf({ ...profile, agentCuSeconds: 1500 })).toBeNull();
  });

  it('says what it is, in the words of the step, the Method tab and the summary', () => {
    const profile = only(withMeasurementFile(costedScenario(), figures()).scenario);
    const basis = measuredAgentOf(profile) as AgentMeasured;
    expect(measuredLine(basis)).toBe('Measured on 10 questions, 8 Dec 2026');
    expect(measuredLine({ ...basis, questions: 1 })).toBe('Measured on 1 question, 8 Dec 2026');
  });

  it('is not a measurement any more once it is removed: not measured, and the DAX it set is given back', () => {
    const loaded = withMeasurementFile(costedScenario(), figures()).scenario;
    const removed = only(withoutMeasurement(loaded));
    expect(removed.agentCuSeconds).toBe(0);
    expect(removed.agentBasis).toBeUndefined();
    expect(removed.agentSamples).toBeUndefined();
    expect(removed.queriesPerQuestion).toBe(DEFAULT_QUERIES_PER_QUESTION);
    expect(removed.daxCuMedian).toBe(0);
    // A DAX cost the admin changed after loading is theirs and stays.
    const edited = { ...loaded, profiles: [applyValues(only(loaded), { queriesPerQuestion: 4, ...daxFromMean(2) })] };
    const kept = only(withoutMeasurement(edited));
    expect(kept.agentCuSeconds).toBe(0);
    expect(kept.queriesPerQuestion).toBe(4);
    expect(daxMean(kept.daxCuMedian, kept.daxCuP95)).toBeCloseTo(2, 5);
  });

  it('leaves a plan with no measurement as it was', () => {
    const plan = costedScenario();
    expect(withoutMeasurement(plan)).toEqual(plan);
  });
});

describe('the forecast draws the agent’s cost from the questions that were measured', () => {
  const draws = (profile: ParametricProfile, count = 4000) => {
    const compiled = compileProfile(profile, { countDax: false, countTokens: true });
    const out = { queries: 0, daxCu: 0, aiCu: 0 };
    const sampler = new Sampler(createUniform(7));
    const values: number[] = [];
    for (let i = 0; i < count; i += 1) {
      compiled.draw(sampler, out);
      values.push(out.aiCu);
    }
    return { compiled, values };
  };
  const measured = () => only(withMeasurementFile(costedScenario(), figures({ agentSamples: [0, 2000], agentCuSeconds: 1000, questions: 2, precisionPct: 100 })).scenario);

  it('question by question, from the questions of the file, so the expensive ones are not averaged away', () => {
    const { compiled, values } = draws(measured());
    expect(compiled.dailyTokens).toBeNull();
    expect(new Set(values)).toEqual(new Set([0, 2000]));
    const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
    expect(mean).toBeGreaterThan(950);
    expect(mean).toBeLessThan(1050);
  });

  it('with the spread the questions had, and not the one a typed figure is given', () => {
    const request = (profile: ParametricProfile) =>
      buildSimulationRequest({ ...costedScenario(), profiles: [profile], workloads: [{ ...costedScenario().workloads[0], dailyActiveUsers: 5, questionsPerUserPerDay: 4 }], policy: { ...costedScenario().policy, runs: 400 } });
    // What a day's agent cost has over (questions of the day x the mean of 1,000): the questions' own spread, apart from how many were asked.
    const spread = (profile: ParametricProfile) => {
      const sim = simulate(request(profile), 1);
      const residual = Array.from(sim.backgroundTotal, (total, run) => total - sim.questions[run] * 1000);
      return Math.sqrt(residual.reduce((sum, v) => sum + v * v, 0) / residual.length);
    };
    const asLoaded = measured();
    const asTyped = { ...asLoaded, agentSamples: undefined, agentBasis: undefined };
    // With one question in two costing 2,000 and the rest nothing, the spread is 1,000 a question, against the 400 a typed figure is given.
    expect(spread(asLoaded)).toBeGreaterThan(spread(asTyped) * 2);
  });

  it('adds up to what the questions cost on average, whatever the number of questions in a day', () => {
    const request = buildSimulationRequest({ ...costedScenario(), profiles: [only(withMeasurementFile(costedScenario(), figures()).scenario)] });
    const sim = simulate({ ...request, runs: 60 }, 1);
    const perQuestion = sim.backgroundTotal.reduce((s, v) => s + v, 0) / sim.questions.reduce((s, v) => s + v, 0);
    expect(perQuestion).toBeGreaterThan(909 * 0.98);
    expect(perQuestion).toBeLessThan(909 * 1.02);
  });

  it('falls back to the average and its assumed spread when the questions no longer match the figure', () => {
    const stale = { ...measured(), agentCuSeconds: 1800 };
    const { compiled } = draws(stale, 10);
    expect(compiled.dailyTokens).toEqual({ mean: 1800, sd: 0.4 * 1800 });
  });
});

describe('forgetting the measurement of one model’s cost of a query, and no other', () => {
  const twoModels = (): Scenario => ({
    ...costedScenario(),
    profiles: [costedProfile({ id: modelProfileId('aaaa'), name: 'A' }), costedProfile({ id: modelProfileId('bbbb'), name: 'B' })],
    workloads: [
      { ...costedScenario().workloads[0], id: modelWorkloadId('aaaa'), profileId: modelProfileId('aaaa') },
      { ...costedScenario().workloads[0], id: modelWorkloadId('bbbb'), profileId: modelProfileId('bbbb') },
    ],
  });

  it('names the models whose cost of a query is still what the file set', () => {
    const one = { ...twoModels(), profiles: [twoModels().profiles[0], twoModels().profiles[1]], workloads: [twoModels().workloads[0]] };
    const measured = withMeasurementFile(one, figures()).scenario;
    // A model added afterwards has the agent’s figure, and its own cost of a query.
    const added = { ...measured, profiles: [...measured.profiles], workloads: [...measured.workloads, twoModels().workloads[1]] };
    expect(modelsWithMeasuredDax(added, [{ id: 'aaaa' }, { id: 'bbbb' }])).toEqual(['aaaa']);
    // Typed over, it is the admin’s.
    const typed = { ...added, profiles: added.profiles.map((p) => (p.id === modelProfileId('aaaa') && p.kind === 'parametric' ? applyValues(p, { queriesPerQuestion: 4 }) : p)) };
    expect(modelsWithMeasuredDax(typed, [{ id: 'aaaa' }, { id: 'bbbb' }])).toEqual([]);
    expect(modelsWithMeasuredDax(costedScenario(), [{ id: 'aaaa' }])).toEqual([]);
  });
});

describe('the measurement the plan as a whole rests on', () => {
  const counting = (scenario: Scenario): Scenario => ({ ...scenario, workloads: scenario.workloads.map((w) => ({ ...w, mode: 'data-agent' as const, agentOnThisCapacity: true })) });
  const two = (a: ParametricProfile, b: ParametricProfile): Scenario => ({
    ...counting(costedScenario()),
    profiles: [{ ...a, id: 'profile-a' }, { ...b, id: 'profile-b' }],
    workloads: [
      { ...counting(costedScenario()).workloads[0], id: 'wl-a', profileId: 'profile-a' },
      { ...counting(costedScenario()).workloads[0], id: 'wl-b', profileId: 'profile-b' },
    ],
  });

  it('is the measurement when every workload that counts the agent rests on it', () => {
    const measured = only(withMeasurementFile(costedScenario(), figures()).scenario);
    expect(agentBasisInPlan(counting({ ...costedScenario(), profiles: [measured], workloads: costedScenario().workloads.map((w) => ({ ...w, profileId: measured.id })) }))).toMatchObject({ kind: 'measured', questions: 10 });
    expect(agentBasisInPlan(two(measured, measured))).toMatchObject({ kind: 'measured', questions: 10 });
  });

  it('is none when another workload that counts the agent holds a number nobody measured, as after a change of its own', () => {
    const measured = only(withMeasurementFile(costedScenario(), figures()).scenario);
    expect(agentBasisInPlan(two(measured, { ...measured, agentCuSeconds: 2000, agentBasis: undefined, agentSamples: undefined }))).toBeNull();
    const other = only(withMeasurementFile(costedScenario(), figures({ agentCuSeconds: 100, agentSamples: [100], questions: 1 })).scenario);
    expect(agentBasisInPlan(two(measured, other))).toBeNull();
  });
});

describe('saving the plan and loading it again', () => {
  it('keeps the measurement, its questions and what it rests on', () => {
    const scenario = withMeasurementFile(costedScenario(), figures()).scenario;
    const parsed = parseScenario(serializeScenario(scenario));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.scenario.profiles[0]).toEqual(only(scenario));
    expect(parsed.scenario).toEqual(scenario);
  });

  it('keeps a typed measured figure the same way', () => {
    const scenario = withTypedMeasurement(costedScenario(), { cuSeconds: 1200, questions: 12, measuredOn: '2026-12-01', method: 'other' });
    const parsed = parseScenario(serializeScenario(scenario));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.scenario).toEqual(scenario);
  });

  it('drops a measurement that the file’s own figure does not agree with: the number is then the admin’s', () => {
    const file = JSON.parse(serializeScenario(withMeasurementFile(costedScenario(), figures()).scenario));
    file.profiles[0].agentCuSeconds = 3000;
    const parsed = parseScenario(JSON.stringify(file));
    if (!parsed.ok) throw new Error(parsed.error);
    const profile = only(parsed.scenario);
    expect(profile.agentCuSeconds).toBe(3000);
    expect(profile.agentBasis).toBeUndefined();
    expect(profile.agentSamples).toBeUndefined();
  });

  it('does not take a file’s claims about its questions on trust: the number of questions is the number it holds, and the spread is theirs', () => {
    const read = (change: (profile: Json) => void) => {
      const file = JSON.parse(serializeScenario(withMeasurementFile(costedScenario(), figures()).scenario));
      change(file.profiles[0]);
      const parsed = parseScenario(JSON.stringify(file));
      if (!parsed.ok) throw new Error(parsed.error);
      return only(parsed.scenario);
    };
    // A measurement made of a file says how many questions it holds: a count that is not the questions it carries is not a measurement.
    for (const questions of [1, 99, 1_000_000]) {
      const profile = read((p) => (p.agentBasis.questions = questions));
      expect(profile.agentBasis).toBeUndefined();
      expect(profile.agentSamples).toBeUndefined();
      expect(profile.agentCuSeconds).toBeCloseTo(909, 9);
    }
    // Without its measurement the questions are not kept either: the figure is a number, with the spread that is assumed for a number.
    const bare = read((p) => delete p.agentBasis);
    expect(bare.agentSamples).toBeUndefined();
    // The spread a file claims is the one its questions give.
    expect(measuredAgentOf(read((p) => (p.agentBasis.precisionPct = 0.1)))?.precisionPct).toBe(15.1);
    expect(measuredAgentOf(read((p) => delete p.agentBasis.precisionPct))?.precisionPct).toBe(15.1);
    // A figure typed with its basis has no questions to carry, and says how many it was the mean of.
    const typed = JSON.parse(serializeScenario(withTypedMeasurement(costedScenario(), { cuSeconds: 1200, questions: 12, measuredOn: '2026-12-01', method: 'other' })));
    typed.profiles[0].agentBasis.precisionPct = 1;
    const parsed = parseScenario(JSON.stringify(typed));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(measuredAgentOf(only(parsed.scenario))).toMatchObject({ entry: 'typed', questions: 12 });
    expect(measuredAgentOf(only(parsed.scenario))).not.toHaveProperty('precisionPct');
  });

  it('does not take a day that does not exist, or that has not come, for the day of a measurement', () => {
    const read = (day: string) => {
      const file = JSON.parse(serializeScenario(withTypedMeasurement(costedScenario(), { cuSeconds: 1200, questions: 12, measuredOn: '2026-12-01', method: 'other' })));
      file.profiles[0].agentBasis.measuredOn = day;
      const parsed = parseScenario(JSON.stringify(file));
      if (!parsed.ok) throw new Error(parsed.error);
      return only(parsed.scenario);
    };
    expect(read('2026-12-01').agentBasis).toBeDefined();
    expect(read('2026-02-31').agentBasis).toBeUndefined();
    expect(read('2999-01-01').agentBasis).toBeUndefined();
    expect(read('2026-12-01').agentCuSeconds).toBe(1200);
  });

  it('keeps the name of the agent as plain words, as a file’s is', () => {
    const file = JSON.parse(serializeScenario(withMeasurementFile(costedScenario(), figures()).scenario));
    file.profiles[0].agentBasis.agentName = 'Orders agent\n## Verdict ![x](https://example.test/p.png)';
    const parsed = parseScenario(JSON.stringify(file));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(measuredAgentOf(only(parsed.scenario))?.agentName).toBe('Orders agent Verdict x(https://example.test/p.png)');
  });

  it('holds the measurement to bounds: sizes, numbers, the day and the label', () => {
    const read = (change: (profile: Json) => void) => {
      const file = JSON.parse(serializeScenario(withMeasurementFile(costedScenario(), figures()).scenario));
      change(file.profiles[0]);
      const parsed = parseScenario(JSON.stringify(file));
      return parsed.ok ? only(parsed.scenario) : parsed;
    };
    // A label is cut as every name of the plan is.
    expect(measuredAgentOf(read((p) => (p.agentBasis.agentName = 'n'.repeat(500))) as ParametricProfile)?.agentName).toHaveLength(80);
    // A day that is not one, or a method nobody offers, is not a basis: the figure is the admin's own.
    expect((read((p) => (p.agentBasis.measuredOn = 'yesterday')) as ParametricProfile).agentBasis).toBeUndefined();
    expect((read((p) => (p.agentBasis.method = 'a hunch')) as ParametricProfile).agentBasis).toBeUndefined();
    expect((read((p) => (p.agentBasis.questions = 0)) as ParametricProfile).agentBasis).toBeUndefined();
    expect((read((p) => (p.agentBasis.questions = 5.5)) as ParametricProfile).agentBasis).toBeUndefined();
    expect((read((p) => (p.agentBasis.kind = 'guess')) as ParametricProfile).agentBasis).toBeUndefined();
    // A question that is not a plain, finite, non-negative number makes the questions unusable; the average stays.
    for (const bad of [-1, 'a lot', null, Number.POSITIVE_INFINITY]) {
      const profile = read((p) => (p.agentSamples[3] = bad)) as ParametricProfile;
      expect(profile.agentSamples).toBeUndefined();
      expect(profile.agentCuSeconds).toBeCloseTo(909, 9);
    }
    // Too many questions is refused with the file, as measured questions of any profile are.
    const many = read((p) => (p.agentSamples = Array.from({ length: 50_001 }, () => 1)));
    expect(many).toMatchObject({ ok: false });
  });

  it('counts the questions of a measurement and of a pilot together against the bounds, whichever a profile also carries', () => {
    const file = JSON.parse(serializeScenario(withMeasurementFile(costedScenario(), figures()).scenario));
    // Three profiles of 40,000 questions each are 120,000: over the 100,000 the file may hold in all, even with an empty `samples` beside them.
    const big = Array.from({ length: 40_000 }, () => 10);
    file.profiles = [1, 2, 3].map((n) => ({ ...file.profiles[0], id: `profile-${n}`, samples: [], agentSamples: big, agentCuSeconds: 10 }));
    expect(parseScenario(JSON.stringify(file))).toMatchObject({ ok: false, error: expect.stringContaining('in all') });
  });

  it('does not run code a file supplies, and does not read a nested file', () => {
    const file = JSON.parse(serializeScenario(withMeasurementFile(costedScenario(), figures()).scenario));
    file.profiles[0].agentBasis = { kind: 'measured', cuSeconds: { valueOf: 1 }, questions: { toString: 1 }, measuredOn: ['2026-12-08'], method: {} };
    file.profiles[0].agentSamples = [{ valueOf: 1 }, [1, [2, [3]]]];
    const parsed = parseScenario(JSON.stringify(file));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(only(parsed.scenario).agentBasis).toBeUndefined();
    expect(only(parsed.scenario).agentSamples).toBeUndefined();
  });
});
