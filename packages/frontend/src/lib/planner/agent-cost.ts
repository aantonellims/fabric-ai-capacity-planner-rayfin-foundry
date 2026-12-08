/**
 * What a measurement of the data agent does to the plan: a file that `scripts/measure-data-agent.mjs` wrote becomes the
 * agent's cost per question (with the questions it was made from, so the forecast keeps their spread), the queries a
 * question runs and what a query costs; or the admin types a figure with how it was measured. Loading again replaces,
 * and removing returns to not measured. Nothing else of the plan changes: not the capacity, the load, the usage or the
 * names of the workloads.
 */
import { agentBasisOf, measuredDaxOf } from './agent-basis';
import { daxFromMean } from './dax-cost';
import { cleanLabel, precisionPctOf, type MeasurementFigures } from './measurement';
import { DEFAULT_QUERIES_PER_QUESTION } from './scenario';
import type { AgentMeasured, ParametricProfile, Scenario } from './types';

const round1 = (value: number) => Math.round(value * 10) / 10;
const round2 = (value: number) => Math.round(value * 100) / 100;
const round3 = (value: number) => Math.round(value * 1000) / 1000;

export interface AppliedMeasurement {
  scenario: Scenario;
  /** What the admin should be told about what was and was not taken from the file. */
  notes: string[];
}

const PILOT_NOTE =
  'The questions in this plan are the measured questions of a pilot, from a saved scenario: they stay as they are, and this measurement was not used. Go back to the history in step 4 first.';

/** The profiles some workload uses. */
function usedProfiles(scenario: Scenario): ParametricProfile[] {
  const used = new Set(scenario.workloads.map((w) => w.profileId));
  return scenario.profiles.filter((p): p is ParametricProfile => p.kind === 'parametric' && used.has(p.id));
}

function withoutBasis(profile: ParametricProfile): ParametricProfile {
  const copy = { ...profile };
  delete copy.agentBasis;
  delete copy.agentSamples;
  return copy;
}

/** The DAX a file's questions ran, as the profile holds it. At least one query a question is counted, so a file whose questions mostly ran none keeps the DAX CU-seconds of a question instead. */
function daxOf(figures: MeasurementFigures): NonNullable<AgentMeasured['dax']> | null {
  if (figures.daxQueries <= 0) return null;
  const meanQueriesPerQuestion = round2(figures.meanDaxQueries);
  const sparse = figures.meanDaxQueries < 1;
  const cuPerQuery = sparse ? figures.daxCuSecondsTotal / figures.questions : (figures.daxCuPerQuery ?? 0);
  return { meanQueriesPerQuestion, queriesPerQuestion: sparse ? 1 : meanQueriesPerQuestion, ...daxFromMean(cuPerQuery) };
}

/**
 * The plan with the agent's cost per question taken from a measurement file: for every cost profile of the plan, the mean
 * of the questions and the questions themselves; and, when the plan has one model, the queries per question and the cost
 * of a query that the questions ran, since the file's queries cannot be told apart by model.
 */
export function withMeasurementFile(scenario: Scenario, figures: MeasurementFigures): AppliedMeasurement {
  const targets = usedProfiles(scenario);
  if (targets.length === 0) return { scenario, notes: [PILOT_NOTE] };
  const notes: string[] = [];
  const dax = targets.length === 1 ? daxOf(figures) : null;
  if (targets.length > 1 && figures.daxQueries > 0) {
    notes.push(
      `The plan has ${targets.length} models, and the queries of the file cannot be told apart by model, so each model keeps its own queries per question and cost of a query. Only the agent’s cost was taken.`
    );
  }
  if (targets.length === 1 && figures.daxQueries === 0) notes.push('No question of the file ran a DAX query, so the cost of a query and the queries per question stay as they were.');
  if (usedProfiles(scenario).length < new Set(scenario.workloads.map((w) => w.profileId)).size) {
    notes.push('A workload that uses the measured questions of a pilot keeps them.');
  }

  const cuSeconds = round3(figures.agentCuSeconds);
  // The spread is the questions' own, whatever the figures claim: it is what a saved plan is read back to.
  const precisionPct = precisionPctOf(figures.agentSamples);
  const label = cleanLabel(figures.agentName);
  const basis: AgentMeasured = {
    kind: 'measured',
    entry: 'file',
    cuSeconds,
    questions: figures.questions,
    measuredOn: figures.measuredOn,
    method: 'script',
    ...(label !== '' ? { agentName: label } : {}),
    ...(precisionPct !== null ? { precisionPct: round1(precisionPct) } : {}),
    billingRows: round2(figures.meanBillingRows),
    ...(dax ? { dax } : {}),
  };
  const ids = new Set(targets.map((p) => p.id));
  return {
    scenario: {
      ...scenario,
      profiles: scenario.profiles.map((p) => {
        if (p.kind !== 'parametric' || !ids.has(p.id)) return p;
        return {
          ...withoutBasis(p),
          agentCuSeconds: cuSeconds,
          agentSamples: figures.agentSamples.slice(),
          agentBasis: basis,
          ...(dax ? { queriesPerQuestion: dax.queriesPerQuestion, daxCuMedian: dax.daxCuMedian, daxCuP95: dax.daxCuP95 } : {}),
        };
      }),
    },
    notes,
  };
}

/** What the admin gives for a measured figure they typed. */
export interface TypedMeasurement {
  cuSeconds: number;
  questions: number;
  measuredOn: string;
  method: AgentMeasured['method'];
}

/** The plan with a figure the admin measured themselves: it counts as measured because they say how many questions it is the mean of, when, and with what. */
export function withTypedMeasurement(scenario: Scenario, input: TypedMeasurement): Scenario {
  const basis: AgentMeasured = { kind: 'measured', entry: 'typed', cuSeconds: input.cuSeconds, questions: input.questions, measuredOn: input.measuredOn, method: input.method };
  return {
    ...scenario,
    profiles: scenario.profiles.map((p) => (p.kind === 'parametric' ? { ...withoutBasis(p), agentCuSeconds: input.cuSeconds, agentBasis: basis } : p)),
  };
}

/** The plan back to not measured: the agent's cost is empty, and so is the DAX that the file set, unless it was changed since. */
export function withoutMeasurement(scenario: Scenario): Scenario {
  if (!scenario.profiles.some((p) => agentBasisOf(p)?.kind === 'measured')) return scenario;
  return {
    ...scenario,
    profiles: scenario.profiles.map((p) => {
      if (p.kind !== 'parametric' || agentBasisOf(p)?.kind !== 'measured') return p;
      const daxWasTheFile = measuredDaxOf(p) !== null;
      return {
        ...withoutBasis(p),
        agentCuSeconds: 0,
        ...(daxWasTheFile ? { queriesPerQuestion: DEFAULT_QUERIES_PER_QUESTION, ...daxFromMean(0) } : {}),
      };
    }),
  };
}
