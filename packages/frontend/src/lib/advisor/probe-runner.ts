/**
 * Runs an admin-approved probe plan against the model, one query at a time, through the Fabric IQ bridge.
 *
 * The gate stays the authority: before every call it must approve that exact query (it belongs to the plan,
 * on the planned model, with budget left), so a plan that was tampered with in memory still cannot run more
 * than the admin approved. Queries run strictly in sequence, pattern by pattern with every repeat of a pattern
 * together, because the cost of each run is later read from the capacity metrics by its time window.
 *
 * A probe only has to run, so `call` is meant to be a summary-only caller (`createFabricIqCaller({ summaryOnly:
 * true })`): the bridge then answers each query with its row count and column names, never the rows. The runner
 * reads nothing from the answer but whether it is an error.
 *
 * The run never throws. What went wrong comes back in the summary: failed queries, queries the gate refused
 * (skipped), and the first few short error messages (no payloads, no identifiers).
 */
import { isAbortError, normalizeOutcome, safeMessage, type FabricIqCall, type FabricIqOutcome } from './fabric-iq/caller';
import type { GateDecision, ProbeExecution, ProbePlan } from './probes';

/** The part of ProbeGate the runner uses. */
export interface ProbeRunGate {
  check(args: { artifactId?: unknown; daxQueries?: unknown; maxRows?: unknown }): GateDecision;
  record(patternIds: string[], startedAt: Date): void;
  complete(patternIds: string[], endedAt: Date, ok: boolean): void;
  executions(): ProbeExecution[];
}

export interface ProbeProgress {
  /** Queries handled so far: run, failed or refused. */
  done: number;
  total: number;
  /** For example "slice 2/3": the pattern id and the repeat. */
  label: string;
}

/** What a run did: every query that was tried, with its time window, and the totals. */
export interface ProbeRunSummary {
  /** As the gate recorded them. */
  executions: ProbeExecution[];
  /** Queries that ran and answered. */
  executed: number;
  /** Queries that were sent and failed, or whose answer never came. */
  failed: number;
  /** Queries that were not sent: refused by the gate, or left over when the run stopped. */
  skipped: number;
  /** At most 5 short messages. */
  errors: string[];
  /** When the first query was sent, ISO 8601 UTC. Null when none was. */
  startedAt: string | null;
  /** When the last query that was sent came back. */
  endedAt: string | null;
}

export interface RunProbePlanOptions {
  plan: Pick<ProbePlan, 'modelArtifactId' | 'repeats' | 'patterns'>;
  call: FabricIqCall;
  gate: ProbeRunGate;
  onProgress?: (progress: ProbeProgress) => void;
  /** The admin's Stop button: the run returns what it did so far. */
  signal?: AbortSignal;
  /** Rows to ask for per query. The gate refuses more than 100. */
  maxRows?: number;
  /** A model that fails this many queries in a row is not going to answer the rest. */
  maxConsecutiveFailures?: number;
  now?: () => Date;
}

const MAX_ERRORS = 5;
const MAX_ERROR_CHARS = 200;

const clip = (text: string) => (text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text);

function addError(errors: string[], text: string): void {
  const line = clip(text);
  if (errors.length < MAX_ERRORS && !errors.includes(line)) errors.push(line);
}

/** Why the run stopped always shows, even when the first errors filled the list. */
function addStopReason(errors: string[], text: string): void {
  const line = clip(text);
  if (errors.includes(line)) return;
  if (errors.length < MAX_ERRORS) errors.push(line);
  else errors[MAX_ERRORS - 1] = line;
}

function isoOf(date: Date): string {
  return (Number.isFinite(date.getTime()) ? date : new Date()).toISOString();
}

function checkWithGate(gate: ProbeRunGate, args: { artifactId: string; daxQueries: string[]; maxRows: number }): GateDecision {
  try {
    return gate.check(args);
  } catch {
    return { approve: false, reason: 'The gate could not check this query' };
  }
}

/** The gate must approve exactly this pattern as a probe; anything else means the query is not sent. */
function readDecision(decision: GateDecision, patternId: string): { ids: string[] } | { refusal: string } {
  if (!decision.approve) return { refusal: safeMessage(decision.reason, 150) || 'The gate refused this query' };
  if (decision.kind !== 'probe' || decision.patternIds.length !== 1 || decision.patternIds[0] !== patternId) {
    return { refusal: 'The gate did not approve this query as a probe' };
  }
  return { ids: decision.patternIds };
}

export async function runProbePlan(options: RunProbePlanOptions): Promise<ProbeRunSummary> {
  const { plan, call, gate, onProgress, signal, maxRows = 50, now = () => new Date() } = options;
  const maxConsecutiveFailures = Math.max(1, options.maxConsecutiveFailures ?? 3);
  const queue = plan.patterns.flatMap((pattern) => {
    const runs = Number.isFinite(pattern.executions) ? Math.max(0, Math.floor(pattern.executions)) : 0;
    return Array.from({ length: runs }, (_, index) => ({ pattern, repeat: index + 1, runs }));
  });
  const total = queue.length;

  const errors: string[] = [];
  let executed = 0;
  let failed = 0;
  let skipped = 0;
  let done = 0;
  let consecutiveFailures = 0;
  let startedAt: Date | null = null;
  let endedAt: Date | null = null;
  /** Why the loop ended before the queue did. */
  let stopped: 'admin' | 'failures' | null = null;

  const progress = (label: string) => {
    done++;
    try {
      onProgress?.({ done, total, label });
    } catch {
      // A progress display that fails must not leave a probe half recorded.
    }
  };

  for (const { pattern, repeat, runs } of queue) {
    if (signal?.aborted) {
      stopped = 'admin';
      break;
    }
    const label = `${pattern.id} ${repeat}/${runs}`;
    const args = { artifactId: plan.modelArtifactId, daxQueries: [pattern.dax], maxRows };

    const verdict = readDecision(checkWithGate(gate, args), pattern.id);
    if ('refusal' in verdict) {
      skipped++;
      addError(errors, `${pattern.id}: ${verdict.refusal}`);
      progress(label);
      continue;
    }
    const patternIds = verdict.ids;

    const sentAt = now();
    startedAt ??= sentAt;
    gate.record(patternIds, sentAt);

    let outcome: FabricIqOutcome;
    try {
      outcome = normalizeOutcome(await call('ExecuteQuery', args, signal));
    } catch (error) {
      outcome = isAbortError(error)
        ? { ok: false, code: 'aborted', message: 'The query was stopped before it answered.' }
        : { ok: false, code: 'unavailable', message: 'Fabric IQ could not be reached.' };
    }

    const answeredAt = now();
    endedAt = answeredAt;
    gate.complete(patternIds, answeredAt, outcome.ok);

    if (outcome.ok) {
      executed++;
      consecutiveFailures = 0;
    } else {
      failed++;
      consecutiveFailures++;
      addError(errors, `${pattern.id}: ${safeMessage(outcome.message, 150) || 'The query failed.'}`);
    }
    progress(label);

    if (!outcome.ok && outcome.code === 'aborted') {
      stopped = 'admin';
      break;
    }
    if (!outcome.ok && consecutiveFailures >= maxConsecutiveFailures) {
      stopped = 'failures';
      break;
    }
  }

  const left = total - done;
  if (left > 0) {
    skipped += left;
    addStopReason(
      errors,
      stopped === 'failures'
        ? `Stopped after ${consecutiveFailures} queries failed in a row; ${left} of ${total} did not run.`
        : `Stopped by the admin; ${left} of ${total} queries did not run.`
    );
  }

  return {
    executions: gate.executions(),
    executed,
    failed,
    skipped,
    errors,
    startedAt: startedAt ? isoOf(startedAt) : null,
    endedAt: endedAt ? isoOf(endedAt) : null,
  };
}
