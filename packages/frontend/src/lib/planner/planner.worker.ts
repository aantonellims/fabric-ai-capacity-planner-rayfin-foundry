import { simulateAll } from './simulate';
import type { Simulation, SimulationRequest } from './types';

export interface WorkerRequest {
  id: number;
  request: SimulationRequest;
}

export type WorkerResponse =
  | { id: number; ok: true; simulations: Simulation[] }
  | { id: number; ok: false; error: string };

interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse, transfer?: Transferable[]) => void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  const { id, request } = event.data;
  try {
    const simulations = simulateAll(request);
    // The same simulation can appear twice for duplicate scales, and a buffer may only be listed once.
    const buffers = new Set<ArrayBuffer>();
    for (const s of simulations) {
      for (const series of s.interactive) buffers.add(series.buffer as ArrayBuffer);
      buffers.add(s.backgroundPerTimepoint.buffer as ArrayBuffer);
      buffers.add(s.interactiveTotal.buffer as ArrayBuffer);
      buffers.add(s.backgroundTotal.buffer as ArrayBuffer);
      if (s.onDemandTotal) buffers.add(s.onDemandTotal.buffer as ArrayBuffer);
      buffers.add(s.questions.buffer as ArrayBuffer);
    }
    scope.postMessage({ id, ok: true, simulations }, [...buffers]);
  } catch (error) {
    scope.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : 'The simulation failed.',
    });
  }
};
