/**
 * What the test queries cost, read from the capacity events of the Fabric Platform Monitoring accelerator: one record
 * for each operation, with its own CU cost, a few seconds after it ended. The probes run one at a time and the app
 * knows when each started and ended, so each run is matched to the operations that started in its call; no hour of the
 * Capacity Metrics app has to be waited for, and no figure is spread over a mix of queries.
 *
 * The first probe after an idle spell makes the service load the model: the events hold that as an operation of the
 * same kind, a second or so before the query's own. The runs of a plan follow each other within seconds, so only the
 * first run can follow an idle spell: of the operations that started in its call the last is its query and the earlier
 * ones are loads, which are taken out of the figures (a load is not what a query costs). In every other run all the
 * operations that started in the call are the query's own and are added up: a query that returned 5,000 rows made two
 * operations in each of 20 runs of a test (0.256 and 1.248 CU seconds), and taking the last alone counted 17% too
 * little. The events say nothing that tells a load from a second operation of the query, so a first run that made two
 * operations of its own is still counted by its last one.
 */
import { MAX_OPERATIONS_SPAN_MS } from '@rayfin-app/shared';

import type { EventOperation } from '@/lib/flow/events-source';

import type { ProbeCostResult } from './contracts';
import { COMMON_CAVEATS, MATCH_TOLERANCE_MS, MIN_VISIBLE_SHARE, OPEN_EXECUTION_MS, fromOperations, usableRuns, type Run } from './probe-costs';
import type { ProbeExecution, ProbePlan } from './probes';

/**
 * After this long the operations of a run have arrived: the accelerator recorded a query 10 to 20 seconds after it
 * ended in a test (95 in 100 within 18 s, the slowest at 20 s), so a run read a minute and a half later with
 * operations missing was not recorded.
 */
export const EVENTS_SETTLED_MS = 90_000;

/** Fabric records an operation in steps of about 16 ms, each costing at least this much, and no query lighter than a step. */
const RECORDING_FLOOR_CU = 0.256;

/** Time added before the first run and after the last when reading the events: the clock of the browser is not the capacity's. */
const WINDOW_SLACK_MS = 15_000;

/** A clock offset this large is said in the caveats; a smaller one is moved silently. */
const CLOCK_NOTE_MS = 500;

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const round = (value: number) => Math.round(value * 1000) / 1000;

/**
 * The moments to read the operations between: from a little before the first query was sent to a little after the last
 * one answered. Null when no execution has a usable time, or the runs span more than the function reads at once.
 */
export function eventsProbeWindow(executions: readonly Pick<ProbeExecution, 'startedAt' | 'endedAt'>[]): { fromUtc: string; toUtc: string } | null {
  const times = executions
    .flatMap((e) => [e.startedAt, e.endedAt ?? e.startedAt])
    .filter((value): value is string => typeof value === 'string' && ISO_Z.test(value))
    .map((value) => Date.parse(value))
    .filter((ms) => Number.isFinite(ms));
  if (times.length === 0) return null;
  const from = Math.min(...times) - WINDOW_SLACK_MS;
  // The read stops before its end moment, so a query that ended at the last time still counts.
  const to = Math.max(...times) + WINDOW_SLACK_MS + 1;
  if (to - from > MAX_OPERATIONS_SPAN_MS) return null;
  return { fromUtc: new Date(from).toISOString(), toUtc: new Date(to).toISOString() };
}

export interface EventsMatch {
  /** The CU of the query of each run, in the order of the runs; null when no operation was found for it. */
  cus: (number | null)[];
  /** Operations that started in the first call before the query that call ran: the service loading the model. */
  loads: EventOperation[];
  /** How many runs after the first made more than one operation: all of them are the query's own, added up. */
  multiple: number;
  /** Operations of the model in the window that no run claims: other people's queries. */
  others: number;
}

/**
 * Matches each run to the operations of its query. An operation belongs to the run in whose call it started, or else to
 * the nearest run within the tolerance of the clocks. In the run that started first the last operation is the query and
 * the earlier ones are loads; in every other run the operations are all the query's and their CU is added up. The runs
 * of a plan are sequential, so no two calls overlap.
 */
export function matchEventOperations(runs: readonly Run[], operations: readonly EventOperation[]): EventsMatch {
  const spans = runs.map((run) => ({ from: run.startMs, to: run.endMs ?? run.startMs + OPEN_EXECUTION_MS }));
  const owned: EventOperation[][] = runs.map(() => []);
  let others = 0;
  for (const operation of [...operations].sort((a, b) => a.startMs - b.startMs)) {
    let best = -1;
    let bestGap = Number.POSITIVE_INFINITY;
    spans.forEach((span, index) => {
      const gap = operation.startMs < span.from ? span.from - operation.startMs : operation.startMs > span.to ? operation.startMs - span.to : 0;
      if (gap <= MATCH_TOLERANCE_MS && gap < bestGap) {
        best = index;
        bestGap = gap;
      }
    });
    if (best < 0) others += 1;
    else owned[best].push(operation);
  }

  const first = runs.reduce((earliest, run, index) => (run.startMs < runs[earliest].startMs ? index : earliest), 0);
  const loads: EventOperation[] = [];
  let multiple = 0;
  const cus = owned.map((own, index) => {
    if (own.length === 0) return null;
    if (index === first) {
      loads.push(...own.slice(0, -1));
      return own[own.length - 1].cuSeconds;
    }
    if (own.length > 1) multiple += 1;
    return round(own.reduce((total, operation) => total + operation.cuSeconds, 0));
  });
  return { cus, loads, multiple, others };
}

const NO_PLAN: ProbeCostResult = {
  ok: false,
  code: 'no-plan',
  message: 'No probe query has run for this plan, so there is nothing to measure.',
  remedy: 'Ask the admin to approve a probe plan and let the advisor run it, then read the costs again.',
  source: 'events',
};

/** The caveats that belong to reading the cost from the capacity events. */
function eventsCaveats(input: { runs: number; matched: number; settled: boolean; match: EventsMatch; truncated: boolean; clockOffsetMs: number }): string[] {
  const { runs, matched, settled, match, truncated, clockOffsetMs } = input;
  const caveats = [
    'Each figure is the cost of one query as the capacity recorded it, read from the Capacity Events accelerator seconds after the query ended: there is no refresh to wait for. The accelerator holds only what happened after it started collecting.',
  ];
  if (Math.abs(clockOffsetMs) >= CLOCK_NOTE_MS) {
    const seconds = Math.round(Math.abs(clockOffsetMs) / 100) / 10;
    caveats.push(
      `The clock of this browser is ${seconds} s ${clockOffsetMs > 0 ? 'ahead of' : 'behind'} Azure’s (measured against the app’s backend, to within a fraction of a second): the times of the queries were moved by that much before they were matched to their operations.`
    );
  }
  if (match.loads.length > 0) {
    const cost = round(match.loads.reduce((total, load) => total + load.cuSeconds, 0));
    caveats.push(
      `The service loaded the model before the first probe (${plural(match.loads.length, 'operation', 'operations')}, ${cost} CU seconds). That is a one-off after an idle spell, not a cost per query, so it was taken out.`
    );
  }
  if (match.multiple > 0) {
    caveats.push(
      `${plural(match.multiple, 'probe query', 'probe queries')} made more than one operation (a query that returned thousands of rows did, in a test): their CU seconds are added up, so each figure is what the whole query cost.`
    );
  }
  if (settled && matched < runs) {
    caveats.push(
      `${plural(runs - matched, 'probe query', 'probe queries')} of ${runs} ${runs - matched === 1 ? 'is' : 'are'} not recorded as an operation: Fabric records only queries that last about 16 ms or more, and one recorded costs at least ${RECORDING_FLOOR_CU} CU seconds. The figures are over the recorded ones, so they are a ceiling for a typical query.`
    );
  }
  if (match.others > 0) {
    caveats.push(`${plural(match.others, 'other query', 'other queries')} on the model ran in the same minutes and ${match.others === 1 ? 'is' : 'are'} not counted.`);
  }
  if (truncated) caveats.push('The minutes held more operations than one read returns, so only the oldest were read.');
  return caveats;
}

/**
 * The cost of the executed probes from the operations the capacity events hold for the model in the minutes they ran.
 * When fewer than 60% of the runs have an operation yet, the result is `pending-refresh`: the events arrive 10 to 20
 * seconds after a query ends, and the app asks again. Once a minute and a half has passed, what is there is taken
 * as it is, because a query that lasts less than a recording step has no operation; with none at all the result is `inconclusive`.
 */
export function computeProbeCostsFromEvents(
  plan: ProbePlan,
  executions: ProbeExecution[],
  operations: readonly EventOperation[],
  options: { now?: number; truncated?: boolean; clockOffsetMs?: number } = {}
): ProbeCostResult {
  if (executions.length === 0) return NO_PLAN;
  const runs = usableRuns(plan, executions);
  if (runs.length === 0) {
    return {
      ok: false,
      code: 'error',
      message: 'Every probe execution failed or does not belong to this plan, so there is nothing to measure.',
      remedy: 'Check the queries of the plan against the model and run the probes again.',
      source: 'events',
    };
  }

  const match = matchEventOperations(runs, operations);
  const matched = match.cus.filter((cu) => cu !== null).length;
  const lastMs = Math.max(...runs.map((run) => run.endMs ?? run.startMs));
  const settled = Number.isFinite(lastMs) && (options.now ?? Date.now()) - lastMs >= EVENTS_SETTLED_MS;

  if (matched < MIN_VISIBLE_SHARE * runs.length && !(settled && matched > 0)) {
    if (!settled) {
      return {
        ok: false,
        code: 'pending-refresh',
        message: `${matched} of ${plural(runs.length, 'probe query', 'probe queries')} show in the capacity events so far. The accelerator records a query 10 to 20 seconds after it ends.`,
        remedy: 'The app asks again by itself; if it finds nothing, “Check again” reads it once more.',
        source: 'events',
      };
    }
    return {
      ok: false,
      code: 'inconclusive',
      message: `The Capacity Events accelerator holds no operation of this model for the minutes the probes ran, more than a minute after they ended.`,
      remedy:
        'Check that the accelerator was collecting events for this capacity when the probes ran (it holds only what happened after it started). Just after the capacity was resumed from a pause its events can reach the accelerator minutes late while it catches up, so read again in a few minutes; or measure real questions with a pilot (Calibrate tab).',
      source: 'events',
    };
  }

  const result = fromOperations(plan, runs, match.cus, [
    ...eventsCaveats({ runs: runs.length, matched, settled, match, truncated: options.truncated === true, clockOffsetMs: options.clockOffsetMs ?? 0 }),
    ...COMMON_CAVEATS,
  ]);
  return result.ok ? { ...result, source: 'events' } : result;
}
