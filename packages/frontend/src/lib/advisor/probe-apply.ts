/**
 * Putting what the test queries measured into the plan: which workload the cost is for, the patch that says so,
 * and whether the plan already holds it. The admin decides with a button, so this patch is not shown for approval
 * again the way the ones the advisor proposes are.
 */
import type { ProbeQuality } from '@/lib/flow/confidence';
import { modelWorkloadId } from '@/lib/flow/workloads';
import { daxMean } from '@/lib/planner/dax-cost';
import { formatPrecision } from '@/lib/planner/format';
import type { Scenario, Workload } from '@/lib/planner/types';

import type { ProbeCostSource, ScenarioPatch } from './contracts';
import { mixText } from './probe-settings';
import type { ProbeCostsCard } from './tools';

/** The Capacity Metrics app reports what a query cost this long after it ran. */
export const METRICS_LAG_MINUTES = { from: 15, to: 60 } as const;

/** The accelerator's capacity events hold a query this long after it ended (in a test on an F8, 95 in 100 within 18 seconds, the slowest at 20). */
export const EVENTS_LAG_SECONDS = { from: 10, to: 20 } as const;

/** Local clock time of an instant as "14:32". Empty when the instant is not a date. */
export function clockTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
}

/** When the cost of queries that ran until `finishedAt` should be in the metrics, as "14:47 to 15:32". Empty when unknown. */
export function metricsWindow(finishedAt: string): string {
  const end = new Date(finishedAt).getTime();
  if (Number.isNaN(end)) return '';
  const at = (minutes: number) => clockTime(new Date(end + minutes * 60_000).toISOString());
  return `${at(METRICS_LAG_MINUTES.from)} to ${at(METRICS_LAG_MINUTES.to)}`;
}

/** What to tell the admin about when the cost of test queries is there, by where it is read from. `finishedAt` is when the run ended. */
export function costArrival(via: ProbeCostSource, finishedAt: string | null): string {
  if (via === 'events') {
    return `The capacity events hold what a query cost ${EVENTS_LAG_SECONDS.from} to ${EVENTS_LAG_SECONDS.to} seconds after it ended, and the app reads them by itself.`;
  }
  const window = finishedAt ? metricsWindow(finishedAt) : '';
  return `The Capacity Metrics app reports what a query cost ${METRICS_LAG_MINUTES.from} to ${METRICS_LAG_MINUTES.to} minutes after it ran${window ? `, so from about ${window}` : ''}.`;
}

/**
 * The workload a model's measured cost belongs to: the one the flow made for the model, or the only workload the
 * plan has. Null when the plan has several and none is the model's, so the admin has to choose the model first.
 */
export function probeTarget(scenario: Scenario, modelArtifactId: string): Workload | null {
  const own = scenario.workloads.find((w) => w.id === modelWorkloadId(modelArtifactId));
  if (own) return own;
  return scenario.workloads.length === 1 ? scenario.workloads[0] : null;
}

/** The change that gives the target workload the average cost of a query the test queries measured. */
export function probeCostPatch(costs: ProbeCostsCard, target: Workload): ScenarioPatch {
  const plan = costs.plan;
  const questions = plan?.questions;
  const precision = typeof costs.precisionPct === 'number' ? `, give or take ${formatPrecision(costs.precisionPct)}` : '';
  const from = `read from ${costs.source === 'events' ? 'the capacity events of the Capacity Events accelerator' : 'the Capacity Metrics app'}`;
  if (questions) {
    const measured = costs.queries === 1 ? '1 question' : `${costs.queries} questions`;
    const left = questions.asked > costs.queries ? ` (${questions.asked - costs.queries} of the ${questions.asked} given had no cost: unanswered by the model, failed or not read yet)` : '';
    return {
      title: `Use the cost of your questions on ${costs.modelName}`.slice(0, 120),
      rationale: `The average of ${measured} the admin gave, each as one query the advisor wrote and the app ran on the model${left}${precision}, ${from}.`,
      evidenceLevel: 'L2',
      workload: { id: target.id },
      cost: { daxCuAverage: costs.averageCuSeconds },
    };
  }
  const queries = costs.queries === 1 ? '1 test query' : `${costs.queries} test queries`;
  const how = plan
    ? ` (${plan.patterns} distinct questions${plan.planned ? `, ${mixText(plan.planned)}` : ''}${plan.coverageScore !== null ? `, spread over the model ${plan.coverageScore}/100` : ''})`
    : '';
  return {
    title: `Use the cost measured on ${costs.modelName}`.slice(0, 120),
    rationale: `The average of ${queries}${how} on the model${precision}, ${from}.`,
    evidenceLevel: 'L2',
    workload: { id: target.id },
    cost: { daxCuAverage: costs.averageCuSeconds },
  };
}

/** The share of test queries planned and measured, as `ProbeQuality` says it: how many, how steady, how they spread, and whether they kept to the mix asked for. */
export function probeQualityOf(costs: ProbeCostsCard): ProbeQuality {
  const plan = costs.plan;
  const apart = plan?.asked && plan.planned ? Math.max(...(['simple', 'medium', 'complex'] as const).map((c) => Math.abs((plan.planned?.[c] ?? 0) - (plan.asked?.[c] ?? 0)))) : null;
  return {
    queries: costs.queries,
    executions: plan?.executions ?? costs.queries,
    precisionPct: costs.precisionPct ?? null,
    coverageScore: plan?.coverageScore ?? null,
    mixOk: apart === null ? null : apart <= 10,
    ...(plan?.questions ? { questions: { asked: plan.questions.asked } } : {}),
  };
}

/** The plan already uses this average for the model (to the precision the plan stores it). */
export function holdsProbeCost(scenario: Scenario, costs: ProbeCostsCard): boolean {
  const target = probeTarget(scenario, costs.modelArtifactId);
  const profile = target ? scenario.profiles.find((p) => p.id === target.profileId) : undefined;
  if (!profile || profile.kind !== 'parametric') return false;
  const average = costs.averageCuSeconds;
  return Math.abs(daxMean(profile.daxCuMedian, profile.daxCuP95) - average) <= Math.max(5e-6, average * 1e-4);
}
