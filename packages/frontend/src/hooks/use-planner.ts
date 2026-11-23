import { useEffect, useMemo, useState } from 'react';

import { buildPlan, type PlanResult } from '@/lib/planner/plan';
import { scenarioIssues, simulationRequestFrom } from '@/lib/planner/scenario';
import { simulateAll } from '@/lib/planner/simulate';
import type { Scenario, Simulation, SimulationRequest } from '@/lib/planner/types';
import type { WorkerRequest, WorkerResponse } from '@/lib/planner/planner.worker';

const DEBOUNCE_MS = 300;

interface Completed {
  request: SimulationRequest;
  simulations: Simulation[] | null;
  error: string | null;
}

function runInWorker(
  request: SimulationRequest,
  onDone: (result: { simulations?: Simulation[]; error?: string }) => void
): () => void {
  if (typeof Worker === 'undefined') {
    // No worker support (for example a test runner): run on the calling thread.
    const timer = setTimeout(() => {
      try {
        onDone({ simulations: simulateAll(request) });
      } catch (error) {
        onDone({ error: error instanceof Error ? error.message : 'The simulation failed.' });
      }
    }, 0);
    return () => clearTimeout(timer);
  }

  const worker = new Worker(new URL('../lib/planner/planner.worker.ts', import.meta.url), {
    type: 'module',
  });
  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const message = event.data;
    onDone(message.ok ? { simulations: message.simulations } : { error: message.error });
  };
  worker.onerror = () => onDone({ error: 'The forecast could not run in this browser.' });
  const message: WorkerRequest = { id: 1, request };
  worker.postMessage(message);
  return () => worker.terminate();
}

export interface PlannerState {
  plan: PlanResult | null;
  /** A newer forecast is being computed; `plan` still shows the previous one. */
  pending: boolean;
  issues: string[];
  error: string | null;
}

/**
 * Runs the Monte Carlo off the main thread and turns it into a plan.
 * Baseline, ceiling and focus changes reuse the simulation, so they update instantly.
 */
export function usePlanner(scenario: Scenario, focusSku: string | null): PlannerState {
  const { workloads, profiles, usage, policy } = scenario;
  const { runs, seed } = policy;

  const issues = useMemo(() => scenarioIssues({ workloads, profiles }), [workloads, profiles]);

  const request = useMemo(
    () => (issues.length > 0 ? null : simulationRequestFrom({ workloads, profiles, usage, runs, seed })),
    [issues, workloads, profiles, usage, runs, seed]
  );

  const [completed, setCompleted] = useState<Completed | null>(null);

  useEffect(() => {
    if (!request) return undefined;
    let cancelled = false;
    let stop: (() => void) | null = null;
    const timer = setTimeout(() => {
      stop = runInWorker(request, (result) => {
        if (cancelled) return;
        setCompleted({
          request,
          simulations: result.simulations ?? null,
          error: result.error ?? null,
        });
      });
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      stop?.();
    };
  }, [request]);

  const simulations = completed?.simulations ?? null;
  const plan = useMemo(
    () => (simulations ? buildPlan(scenario, simulations, focusSku) : null),
    [scenario, simulations, focusSku]
  );

  return {
    plan,
    pending: request !== null && completed?.request !== request,
    issues,
    error: completed?.error ?? null,
  };
}
