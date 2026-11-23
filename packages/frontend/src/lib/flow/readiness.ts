/**
 * Whether the forecast rests on the admin's own data, so it can be shown as a recommendation instead of a preview
 * of placeholder values. Three things have to be in:
 *
 * - the **capacity**: its load was read from Fabric, or the plan is for a new dedicated capacity, or the admin
 *   entered it by hand;
 * - the **usage**: the admin said how many people will ask and how often, for every model;
 * - the **cost** of a query: measured on the model's history, by test queries, in a pilot, or typed by the admin
 *   (and the data agent's own cost too, when the plan counts it). The planner never guesses it: a cost nobody
 *   measured or typed is empty, and the forecast waits for it.
 *
 * Provenance is not stored in the scenario. It is read from what the advisor already tracks (where the load came
 * from) plus what the planner cannot tell on its own: that numbers were entered by hand (`FlowAcks`), and that a
 * plan came from a file. The cost needs no such mark: it is in the plan or it is not.
 */
import type { LoadSource } from '@/lib/advisor/tools';
import { formatPct } from '@/lib/planner/format';
import { costIssues, defaultScenario } from '@/lib/planner/scenario';
import type { Baseline, Scenario } from '@/lib/planner/types';

import { modelWorkloadId } from './workloads';

const LOAD_NAME = {
  'capacity-metrics': 'the Capacity Metrics app',
  fuam: 'FUAM',
  csv: 'a CSV file',
} as const;

/** What the plan's existing load says about where it came from, or null when it was typed in or is the placeholder. */
export function loadSummary(load: LoadSource, baseline: Baseline): string | null {
  if (baseline.preset === 'none') return 'A new dedicated capacity: nothing else runs on it.';
  if (load.source === 'manual') return null;
  return `Load set from ${LOAD_NAME[load.source]}${load.stale ? ' (stale)' : ''}: ${baseline.currentSku}, average ${formatPct(baseline.avgPct)}, peak ${formatPct(baseline.peakPct)}.`;
}

/**
 * Parts the admin entered by hand: typed numbers cannot be told from placeholders, so the admin says so. The cost is
 * only marked: whether it is there is read from the plan, and an empty one is never ready.
 */
export interface FlowAcks {
  capacity: boolean;
  usage: boolean;
  cost: boolean;
}

export const NO_ACKS: FlowAcks = { capacity: false, usage: false, cost: false };
export const ALL_ACKS: FlowAcks = { capacity: true, usage: true, cost: true };

export type StepKey = keyof FlowAcks;

/** The number of each of these steps as the admin sees it, in the same order as `missing`. */
export const STEP_NUMBER: Record<StepKey, number> = { capacity: 2, usage: 3, cost: 4 };

export interface Readiness {
  capacity: boolean;
  usage: boolean;
  cost: boolean;
  /** All three are in: the forecast is a recommendation, not a preview. */
  ready: boolean;
  /** What is still missing, in the order the steps come. */
  missing: StepKey[];
}

export function readiness(input: {
  scenario: Scenario;
  /** The ids of the semantic models the admin chose. */
  models: string[];
  /** A chosen model's capacity is not known yet, so the load that was read may not be its own. */
  unresolved?: boolean;
  /** Where the existing load came from, as the advisor tracks it. */
  load: LoadSource;
  acks: FlowAcks;
}): Readiness {
  const { scenario, acks } = input;
  const capacity =
    acks.capacity ||
    (input.unresolved !== true && (input.load.source !== 'manual' || scenario.baseline.preset === 'none'));
  const everyoneAsks = scenario.workloads.length > 0 && scenario.workloads.every((w) => w.dailyActiveUsers > 0 && w.questionsPerUserPerDay > 0);
  const everyModelHasUsage = input.models.every((id) => scenario.workloads.some((w) => w.id === modelWorkloadId(id)));
  // The starter plan has users and questions of its own, so they only count once a model was chosen, or the rest of the plan (a file's) was taken as entered.
  const usage = acks.usage || (everyoneAsks && everyModelHasUsage && (input.models.length > 0 || (acks.capacity && acks.cost)));
  // The DAX is what the forecast counts, and the data agent's tokens when it counts them: each must be measured or typed.
  const cost = scenario.workloads.length > 0 && costIssues(scenario).length === 0;

  const missing: StepKey[] = [];
  if (!capacity) missing.push('capacity');
  if (!usage) missing.push('usage');
  if (!cost) missing.push('cost');
  return { capacity, usage, cost, ready: missing.length === 0, missing };
}

/** What the greyed-out forecast says about why it is greyed out, and what to do. */
export function previewMessage(input: { models: number; byHand: boolean; missing: StepKey[] }): string {
  if (input.models === 0 && !input.byHand) {
    return 'Choose a semantic model to start. Until then this is a preview of placeholder values, not a recommendation.';
  }
  const WORDS: Record<StepKey, string> = {
    capacity: 'the capacity’s load (step 2)',
    usage: 'your expected usage (step 3)',
    cost: 'the cost of a query (step 4)',
  };
  const list = input.missing.map((step) => WORDS[step]);
  const joined = list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : (list[0] ?? 'nothing');
  return `Preview only, not a recommendation yet. Still needed: ${joined}.`;
}

/** The scenario without the ids that are made up fresh every time, so two starter scenarios compare equal. */
function fingerprint(scenario: Scenario): string {
  return JSON.stringify({
    baseline: scenario.baseline,
    profiles: scenario.profiles,
    workloads: scenario.workloads.map((w) => ({ ...w, id: '' })),
    usage: scenario.usage,
    policy: scenario.policy,
  });
}

/** True when nothing differs from the placeholder values the planner starts with. */
export function isStarterScenario(scenario: Scenario): boolean {
  return fingerprint(scenario) === fingerprint(defaultScenario());
}
