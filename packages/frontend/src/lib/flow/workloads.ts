/**
 * Keeps the plan's workloads in step with the models the admin chose: one workload per model, named after it,
 * each with a cost profile of its own (the DAX cost differs by model, the data agent's does not). The
 * workloads the flow makes are told apart by their id, so anything the admin added by hand is left alone.
 */
import { agentBasisOf, measuredDaxOf } from '@/lib/planner/agent-basis';
import { daxFromMean } from '@/lib/planner/dax-cost';
import { UNMEASURED_NAME } from '@/lib/planner/profiles';
import { STARTER_PROFILE_ID, defaultWorkload, unmeasuredProfile } from '@/lib/planner/scenario';
import type { AgentBasis, AgentMeasured, ParametricProfile, Scenario, Workload } from '@/lib/planner/types';

const WORKLOAD_PREFIX = 'wl-model-';
const PROFILE_PREFIX = 'profile-model-';

export const modelWorkloadId = (modelId: string) => `${WORKLOAD_PREFIX}${modelId.toLowerCase()}`;
export const modelProfileId = (modelId: string) => `${PROFILE_PREFIX}${modelId.toLowerCase()}`;
export const isModelWorkload = (workload: Pick<Workload, 'id'>) => workload.id.startsWith(WORKLOAD_PREFIX);
/** The semantic model a workload of the flow stands for, or null for a workload the admin added by hand. */
export const modelIdOfWorkload = (workload: Pick<Workload, 'id'>): string | null =>
  isModelWorkload(workload) ? workload.id.slice(WORKLOAD_PREFIX.length) : null;

/** What the plan holds for the data agent's own cost: whether it counts, where it is billed, and the CU seconds of a question (null for a pilot's measured ones). */
export function agentCostOf(scenario: Pick<Scenario, 'workloads' | 'profiles'>): { counted: boolean; cuSeconds: number | null; onDemand: boolean } {
  const counting = scenario.workloads.filter((w) => w.mode === 'data-agent' && w.agentOnThisCapacity);
  const profileId = (counting[0] ?? scenario.workloads[0])?.profileId;
  const profile = scenario.profiles.find((p) => p.id === profileId) ?? scenario.profiles[0];
  return {
    counted: counting.length > 0,
    cuSeconds: profile?.kind === 'parametric' ? profile.agentCuSeconds : null,
    onDemand: counting.length > 0 && counting.every((w) => w.agentOnDemand === true),
  };
}

/** The profile the plan's data agent figure is read from: the one of the first workload that counts it (or the first workload), when it holds a figure per question and not a pilot's measured ones. */
export function agentProfileOf(scenario: Pick<Scenario, 'workloads' | 'profiles'>): ParametricProfile | null {
  const counting = scenario.workloads.filter((w) => w.mode === 'data-agent' && w.agentOnThisCapacity);
  const profileId = (counting[0] ?? scenario.workloads[0])?.profileId;
  const profile = scenario.profiles.find((p) => p.id === profileId) ?? scenario.profiles[0];
  return profile?.kind === 'parametric' ? profile : null;
}

/**
 * The basis the plan as a whole rests on: the one every workload that counts the agent rests on, while the plan still holds the
 * figure it gave. Null when one of them holds another number, or a basis of its own: the plan is then not one thing.
 */
export function agentBasisInPlan(scenario: Pick<Scenario, 'workloads' | 'profiles'>): AgentBasis | null {
  const counting = scenario.workloads.filter((w) => w.mode === 'data-agent' && w.agentOnThisCapacity);
  const considered = counting.length > 0 ? counting : scenario.workloads.slice(0, 1);
  const bases = considered.map((w) => agentBasisOf(scenario.profiles.find((p) => p.id === w.profileId)));
  const [first] = bases;
  if (!first || bases.some((b) => b === null)) return null;
  return bases.every((b) => JSON.stringify(b) === JSON.stringify(first)) ? first : null;
}

/** The measurement the plan as a whole rests on, when its basis is one. */
export function measuredBasisInPlan(scenario: Pick<Scenario, 'workloads' | 'profiles'>): AgentMeasured | null {
  const basis = agentBasisInPlan(scenario);
  return basis?.kind === 'measured' ? basis : null;
}

/** The profile the plan's agent figure is read from, when the plan as a whole rests on a measurement: what the summary and the assumptions say it is made of. */
export function measuredProfileOf(scenario: Pick<Scenario, 'workloads' | 'profiles'>): ParametricProfile | undefined {
  return measuredBasisInPlan(scenario) === null ? undefined : (agentProfileOf(scenario) ?? undefined);
}

/** The chosen models whose cost of a query is still what a measurement of the data agent set: the ones that go back to their history when it is removed. */
export function modelsWithMeasuredDax(scenario: Pick<Scenario, 'profiles'>, models: readonly { id: string }[]): string[] {
  return models.filter((m) => measuredDaxOf(scenario.profiles.find((p) => p.id === modelProfileId(m.id))) !== null).map((m) => m.id);
}

/** The data agent's figure on a profile, with the questions it was made from and its basis: what a profile added later is given. */
export type AgentPart = Pick<ParametricProfile, 'agentCuSeconds'> & Partial<Pick<ParametricProfile, 'agentSamples' | 'agentBasis'>>;

function agentPartOf(profile: ParametricProfile): AgentPart {
  return {
    agentCuSeconds: profile.agentCuSeconds,
    ...(profile.agentSamples ? { agentSamples: profile.agentSamples } : {}),
    ...(profile.agentBasis ? { agentBasis: profile.agentBasis } : {}),
  };
}

/** A profile with another figure for the agent's cost: a number somebody gave, or worked out (with `basis`, from the tokens or the capacity's agents). A measurement it held is gone. */
function withAgentFigure(profile: ParametricProfile, cuSeconds: number, basis?: AgentBasis): ParametricProfile {
  const copy: ParametricProfile = { ...profile, agentCuSeconds: cuSeconds };
  delete copy.agentBasis;
  delete copy.agentSamples;
  if (basis) copy.agentBasis = basis;
  return copy;
}

/** A change of what the data agent costs in the plan: counted or not, where it is billed, a figure, and how the figure was worked out (a basis the plan keeps with it). */
export interface AgentChange {
  counted?: boolean;
  /** Billed on demand (preview) instead of to the capacity: its CU-s leave the capacity's forecast. */
  onDemand?: boolean;
  cuSeconds?: number;
  basis?: AgentBasis;
}

/** A workload billed on demand or not: the key is left out when it is not, so a saved plan that never said it stays as it was. */
function withBilling(workload: Workload, onDemand: boolean): Workload {
  const { agentOnDemand: _gone, ...rest } = workload;
  void _gone;
  return onDemand ? { ...rest, agentOnDemand: true } : rest;
}

/**
 * The scenario with the data agent's tokens counted (or not) for every workload, and what a question costs in
 * tokens set on every cost profile of the starter kind. A figure given here is a number somebody typed or worked out:
 * the measurement the plan held, if any, is gone. `basis` says how a figure was worked out (from the tokens, or from the
 * capacity's agents and the rows per question typed).
 */
export function withAgentCost(scenario: Scenario, change: AgentChange): Scenario {
  const { counted, cuSeconds, basis, onDemand } = change;
  let workloads = scenario.workloads;
  if (counted !== undefined) {
    workloads = workloads.map((w) => {
      const next = { ...w, mode: counted ? ('data-agent' as const) : w.mode, agentOnThisCapacity: counted };
      // An agent that is not counted is billed nowhere: the choice of where goes with it.
      return counted ? next : withBilling(next, false);
    });
  }
  if (onDemand !== undefined) workloads = workloads.map((w) => withBilling(w, onDemand));
  return {
    ...scenario,
    workloads,
    profiles: cuSeconds === undefined ? scenario.profiles : scenario.profiles.map((p) => (p.kind === 'parametric' ? withAgentFigure(p, cuSeconds, basis) : p)),
  };
}

/**
 * The starter plan as the admin who enters the numbers by hand starts from it: what a query costs and what the data
 * agent's own tokens cost are empty, for the admin to type (the planner does not guess them), and the data agent's own
 * cost is not counted until asked for. A plan that is not the starter (one loaded from a file) is not touched here, so
 * the caller says which it is.
 */
export function withHandStarter(scenario: Scenario): Scenario {
  const counted = withAgentCost(scenario, { counted: false });
  return {
    ...counted,
    profiles: counted.profiles.map((p) =>
      p.id === STARTER_PROFILE_ID && p.kind === 'parametric' ? { ...withAgentFigure(p, 0), name: UNMEASURED_NAME, ...daxFromMean(0) } : p
    ),
  };
}

/** The workload the planner starts with, which a chosen model replaces. */
function isStarterWorkload(workload: Workload): boolean {
  const starter = defaultWorkload();
  return (
    workload.name === starter.name &&
    workload.mode === starter.mode &&
    workload.dailyActiveUsers === starter.dailyActiveUsers &&
    workload.questionsPerUserPerDay === starter.questionsPerUserPerDay &&
    workload.profileId === STARTER_PROFILE_ID &&
    workload.daxOnThisCapacity === starter.daxOnThisCapacity &&
    workload.agentOnThisCapacity === starter.agentOnThisCapacity
  );
}

/**
 * The scenario with one workload for each of `models`. A model that has a workload keeps its users, questions and
 * cost; a new one starts with no users (the admin says how many) and a copy of `base` as its cost, and counts the
 * data agent's tokens like the plan does already. Workloads of models that are no longer chosen go, and so does
 * the starter workload once there is a model. With no model and no workload left, the starter workload comes back.
 *
 * `owned` is the models the flow made workloads for. A model workload of any other model (one a plan loaded from a
 * file brought along) is the admin's own and stays. Without it, every model workload counts as the flow's.
 */
export function withModelWorkloads(
  scenario: Scenario,
  models: { id: string; name: string }[],
  base: ParametricProfile,
  owned?: ReadonlySet<string>
): Scenario {
  const ours = (modelId: string) => owned === undefined || owned.has(modelId.toLowerCase());
  const existing = new Map(scenario.workloads.filter(isModelWorkload).map((w) => [w.id, w]));
  const chosen = new Set(models.map((model) => modelWorkloadId(model.id)));
  const agent = scenario.workloads.some(isModelWorkload) ? agentCostOf(scenario) : { counted: false, cuSeconds: null, onDemand: false };
  const agentProfile = scenario.workloads.some(isModelWorkload) ? agentProfileOf(scenario) : null;
  const forModels: Workload[] = models.map((model) => {
    const id = modelWorkloadId(model.id);
    const known = existing.get(id);
    if (known) return { ...known, name: model.name };
    return {
      ...defaultWorkload(modelProfileId(model.id)),
      id,
      name: model.name,
      dailyActiveUsers: 0,
      questionsPerUserPerDay: 0,
      agentOnThisCapacity: agent.counted,
      ...(agent.counted && agent.onDemand ? { agentOnDemand: true } : {}),
    };
  });

  const byHand = scenario.workloads.filter(
    (w) =>
      !chosen.has(w.id) &&
      !(isModelWorkload(w) && ours(w.id.slice(WORKLOAD_PREFIX.length))) &&
      !(models.length > 0 && isStarterWorkload(w))
  );
  let workloads = [...forModels, ...byHand];
  if (workloads.length === 0) workloads = [defaultWorkload()];

  const chosenProfileIds = new Set(models.map((model) => modelProfileId(model.id)));
  const used = new Set(workloads.map((w) => w.profileId));
  const profiles = scenario.profiles.filter((p) =>
    p.id.startsWith(PROFILE_PREFIX) ? chosenProfileIds.has(p.id) || used.has(p.id) : p.id !== STARTER_PROFILE_ID || used.has(p.id)
  );

  const have = new Set(profiles.map((p) => p.id));
  const first = agentProfile === null ? base : { ...base, ...agentPartOf(agentProfile) };
  for (const model of models) {
    const id = modelProfileId(model.id);
    if (!have.has(id) && used.has(id)) {
      profiles.push({ ...first, id, name: model.name });
      have.add(id);
    }
  }
  if (used.has(STARTER_PROFILE_ID) && !have.has(STARTER_PROFILE_ID)) profiles.push(unmeasuredProfile());
  return { ...scenario, workloads, profiles };
}

/**
 * The model's workload on a cost profile of its own, made from `base` when there is none. A pilot's measured
 * questions can take the place of that profile; this gives it back, for when the admin chooses another basis.
 */
export function withModelProfile(scenario: Scenario, model: { id: string; name: string }, base: ParametricProfile): Scenario {
  const profileId = modelProfileId(model.id);
  const workloadId = modelWorkloadId(model.id);
  if (!scenario.workloads.some((w) => w.id === workloadId)) return scenario;
  return {
    ...scenario,
    workloads: scenario.workloads.map((w) => (w.id === workloadId && w.profileId !== profileId ? { ...w, profileId } : w)),
    profiles: scenario.profiles.some((p) => p.id === profileId) ? scenario.profiles : [...scenario.profiles, { ...base, id: profileId, name: model.name }],
  };
}
