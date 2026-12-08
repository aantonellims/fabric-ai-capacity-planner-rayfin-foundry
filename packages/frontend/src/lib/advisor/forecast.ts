/**
 * The advisor's forecast: runs the planner's engine on the current scenario and condenses the
 * plan into the small, numbers-only summary the agent may quote. Every figure here comes from
 * the engine; the agent never computes one.
 */
import { describeBaselineSpikes, describeBaselineSpikesShort } from '@/lib/planner/baseline-note';
import { borderlineAdvice, describeBorderline } from '@/lib/planner/borderline';
import { buildPlan, type PlanResult } from '@/lib/planner/plan';
import type { WorkerRequest, WorkerResponse } from '@/lib/planner/planner.worker';
import { dailyQuestions as plannedQuestions, simulationRequestFrom } from '@/lib/planner/scenario';
import { simulateAll } from '@/lib/planner/simulate';
import type { Scenario, Simulation, SimulationRequest } from '@/lib/planner/types';

import { raiseOptions, scoreConfidence, type Confidence } from '@/lib/flow/confidence';

import type { EvidenceLevel, ForecastSummary } from './contracts';

/* ----------------------------------------------------------------------------------------- *
 * Running the engine
 * ----------------------------------------------------------------------------------------- */

const WORKER_TIMEOUT_MS = 120_000;

class WorkerUnavailableError extends Error {}

function abortError(): Error {
  const error = new Error('The forecast was cancelled.');
  error.name = 'AbortError';
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function runOnMainThread(request: SimulationRequest): Promise<Simulation[]> {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      try {
        resolve(simulateAll(request));
      } catch (error) {
        reject(error);
      }
    }, 0);
  });
}

function runInWorker(request: SimulationRequest, signal?: AbortSignal): Promise<Simulation[]> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('../planner/planner.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      reject(new WorkerUnavailableError());
      return;
    }

    const done = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      settle();
    };
    const onAbort = () => done(() => reject(abortError()));
    const timer = setTimeout(() => done(() => reject(new Error('The forecast took too long.'))), WORKER_TIMEOUT_MS);

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const message = event.data;
      done(() => (message.ok ? resolve(message.simulations) : reject(new Error(message.error))));
    };
    worker.onerror = () => done(() => reject(new WorkerUnavailableError()));
    signal?.addEventListener('abort', onAbort, { once: true });

    const message: WorkerRequest = { id: 1, request };
    worker.postMessage(message);
  });
}

/** Runs the Monte Carlo off the main thread, or on it when workers are unavailable. */
export async function simulateInBackground(
  request: SimulationRequest,
  signal?: AbortSignal
): Promise<Simulation[]> {
  if (signal?.aborted) throw abortError();
  if (typeof Worker === 'undefined') return runOnMainThread(request);
  try {
    return await runInWorker(request, signal);
  } catch (error) {
    if (error instanceof WorkerUnavailableError) return runOnMainThread(request);
    throw error;
  }
}

export async function computePlan(scenario: Scenario, signal?: AbortSignal): Promise<PlanResult> {
  const { workloads, profiles, usage, policy } = scenario;
  const request = simulationRequestFrom({ workloads, profiles, usage, runs: policy.runs, seed: policy.seed });
  const simulations = await simulateInBackground(request, signal);
  return buildPlan(scenario, simulations, null);
}

/* ----------------------------------------------------------------------------------------- *
 * Evidence
 * ----------------------------------------------------------------------------------------- */

export const EVIDENCE_RANK: Record<EvidenceLevel, number> = { L0: 0, L1: 1, L2: 2, L3: 3 };

const EVIDENCE_SENTENCE: Record<EvidenceLevel, string> = {
  L0: 'Evidence L0: nothing about the model was measured; the cost per question is a number the admin typed.',
  L1: 'Evidence L1: the model’s structure was read, but what a query costs was not measured.',
  L2: 'Evidence L2: the DAX cost was measured on the model (its history on the capacity, or approved test queries); the data agent cost is an estimate unless it was measured too.',
  L3: 'Evidence L3: the cost per question was measured in a pilot with real users.',
};

export function evidenceSentence(level: EvidenceLevel): string {
  return EVIDENCE_SENTENCE[level];
}

const CONFIDENCE_SENTENCE: Record<PlanResult['confidence'], string> = {
  starter: 'Forecast confidence: not calibrated with pilot measurements.',
  mixed: 'Forecast confidence: partly calibrated, some workloads are not calibrated with pilot measurements.',
  calibrated: 'Forecast confidence: calibrated with pilot measurements.',
};

const DAX_ONLY_SENTENCE =
  'Only the DAX queries are counted. The data agent’s own token cost is not, and a Fabric data agent would add to this, usually far more than the DAX.';

/** Said whenever the figures carry a margin, or none: the admin must never have to guess what the numbers include. */
function marginSentence(pct: number): string {
  return pct > 0
    ? `Every AI figure includes a ${round1(pct)}% margin on its CU-seconds (DAX and data agent): it makes the sizing safer, not the estimate more accurate.`
    : 'No margin was added to the AI’s CU-seconds.';
}

/* ----------------------------------------------------------------------------------------- *
 * Summary
 * ----------------------------------------------------------------------------------------- */

export interface EvidenceContext {
  level: EvidenceLevel;
  /** Where the existing load came from and how fresh it is, or null when it was entered by hand. */
  baselineNote: string | null;
  /** The model profile the advisor made, if any. */
  profileNote: string | null;
  /** What the app rated the evidence behind the forecast at, when it has: the score is worked out from it and the plan's margin. */
  confidence?: Confidence | null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Keeps three significant-looking digits without printing noise. */
function roundCu(value: number): number {
  if (value >= 100) return Math.round(value);
  if (value >= 10) return round1(value);
  return Math.round(value * 100) / 100;
}

function headlineOf(scenario: Scenario, plan: PlanResult): string {
  const { current, recommended } = plan;
  const ceiling = scenario.policy.ceilingPct;
  if (!recommended) {
    return `No single capacity up to F2048 keeps the planned AI workload within the ${ceiling}% ceiling. Split the workload across capacities or reduce its scope.`;
  }
  if (scenario.baseline.preset === 'none') {
    return `Start with ${recommended.sku}: the smallest capacity that keeps the planned AI workload within the ${ceiling}% ceiling.`;
  }
  if (recommended.sku === current.sku) {
    return `${current.sku} keeps the planned AI workload within the ${ceiling}% ceiling.`;
  }
  return `Move from ${current.sku} to ${recommended.sku} to keep the planned AI workload within the ${ceiling}% ceiling.`;
}

/** The current capacity, its two smaller and two larger neighbours, and the recommended one. */
function skuRows(plan: PlanResult): ForecastSummary['skus'] {
  const indexOf = (sku: string) => plan.metrics.findIndex((m) => m.sku === sku);
  const centre = Math.max(0, indexOf(plan.current.sku));
  const wanted = new Set<number>();
  for (let i = centre - 2; i <= centre + 2; i += 1) {
    if (i >= 0 && i < plan.metrics.length) wanted.add(i);
  }
  if (plan.recommended) wanted.add(indexOf(plan.recommended.sku));
  return [...wanted]
    .filter((i) => i >= 0)
    .sort((a, b) => a - b)
    .slice(0, 12)
    .map((i) => {
      const m = plan.metrics[i];
      return {
        sku: m.sku,
        planningPeakPct: round1(m.planningPeakPct),
        pDelayPct: round1(m.pDelay * 100),
        verdict: m.verdict,
      };
    });
}

export function summarizePlan(
  scenario: Scenario,
  plan: PlanResult,
  evidence: EvidenceContext
): ForecastSummary {
  const { current, recommended, added } = plan;
  const total = added.interactiveCuSecondsPerDay + added.backgroundCuSecondsPerDay;

  const caveats = [evidenceSentence(evidence.level)];
  if (evidence.baselineNote) caveats.push(evidence.baselineNote);
  const spikes = scenario.baseline.spikes;
  if (spikes) caveats.push(describeBaselineSpikes(spikes));
  if (evidence.profileNote) caveats.push(evidence.profileNote);
  caveats.push(CONFIDENCE_SENTENCE[plan.confidence]);
  caveats.push(marginSentence(plan.aiMarginPct));
  if (plan.borderline) caveats.push(`Borderline. ${describeBorderline(plan.borderline, scenario.policy.percentile)}`);
  if (!scenario.workloads.some((w) => w.mode === 'data-agent' && w.agentOnThisCapacity)) caveats.push(DAX_ONLY_SENTENCE);
  if (added.onDemandCuSecondsPerDay !== undefined) {
    caveats.push(
      `The data agent is billed on demand (preview): its ${Math.round(added.onDemandCuSecondsPerDay).toLocaleString('en-US')} CU-seconds a day are not on this capacity and are in none of the load figures; the DAX it runs still is.`
    );
  }
  caveats.push(...plan.notes);

  const scored = evidence.confidence ? scoreConfidence(evidence.confidence, plan) : null;
  const understated = spikes !== undefined && spikes.mode === 'left-out' && spikes.material;
  const headline = [headlineOf(scenario, plan), plan.borderline ? borderlineAdvice(plan.borderline) : null, understated ? `${describeBaselineSpikesShort(spikes)}.` : null]
    .filter((part): part is string => part !== null)
    .join(' ');

  return {
    verdict: recommended ? current.verdict : 'beyond',
    currentSku: scenario.baseline.currentSku,
    recommendedSku: recommended?.sku ?? null,
    headline,
    ceilingPct: scenario.policy.ceilingPct,
    aiMarginPct: plan.aiMarginPct,
    planningPeakPctOnCurrent: round1(current.planningPeakPct),
    pDelayOnCurrentPct: round1(current.pDelay * 100),
    addedAverageCu: roundCu(added.averageCu),
    addedPeakCu: roundCu(added.peakCu),
    dailyQuestions: Math.round(plannedQuestions(scenario)),
    agentSharePct: total > 0 ? round1((added.backgroundCuSecondsPerDay / total) * 100) : 0,
    ...(added.onDemandCuSecondsPerDay !== undefined ? { onDemandCuSecondsPerDay: Math.round(added.onDemandCuSecondsPerDay) } : {}),
    drivers: plan.sensitivity.slice(0, 4).map((row) => ({
      label: row.label,
      lowDelta: round1(row.lowDelta),
      highDelta: round1(row.highDelta),
    })),
    skus: skuRows(plan),
    evidenceLevel: evidence.level,
    ...(plan.borderline
      ? {
          borderline: {
            sku: plan.borderline.sku,
            planningPeakPct: round1(plan.borderline.planningPeakPct),
            ceilingPct: plan.borderline.ceilingPct,
            errorPts: round1(plan.borderline.errorPts),
            saferSku: plan.borderline.saferSku,
            saferPeakPct: plan.borderline.saferPeakPct === null ? null : round1(plan.borderline.saferPeakPct),
          },
        }
      : {}),
    ...(spikes
      ? { baseline: { spikes: spikes.mode, spikeCount: spikes.count, spikeSharePct: round1(spikes.sharePct), material: spikes.material } }
      : {}),
    ...(scored && evidence.confidence
      ? {
          confidence: {
            score: scored.score,
            level: scored.level,
            evidence: scored.evidence,
            marginScale: scored.marginScale === null ? null : Math.round(scored.marginScale * 100) / 100,
            raise: raiseOptions(evidence.confidence, plan).map((option) => `${option.text} (about +${option.gain} points)`),
          },
        }
      : {}),
    caveats,
  };
}
