/**
 * A cost per question for the specs that need a forecast to work on. The app itself starts with none (nobody has
 * measured one, and it does not make one up), so these numbers are a fixture of the tests, never a default.
 */
import { defaultScenario, unmeasuredProfile } from '@/lib/planner/scenario';
import type { ParametricProfile, Scenario } from '@/lib/planner/types';

export function costedProfile(over: Partial<ParametricProfile> = {}): ParametricProfile {
  return { ...unmeasuredProfile(), name: 'Costed questions', daxCuMedian: 2, daxCuP95: 30, agentCuSeconds: 3_550, ...over };
}

/** The app's starting plan with a cost per question in place of "not measured yet". */
export function costedScenario(): Scenario {
  return { ...defaultScenario(), profiles: [costedProfile()] };
}
