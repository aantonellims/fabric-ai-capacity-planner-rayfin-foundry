/**
 * The real implementations behind the advisor's tools, wired together in one place:
 *
 * - the capacity load comes from the source the admin chose (FUAM, or the Capacity Metrics model, which Microsoft
 *   does not support for this) through the Rayfin connectors,
 * - semantic models are found and inspected through the `fabricIq` function (Fabric IQ),
 * - probe queries run through the same function in summary-only mode (which the function enforces for every query that
 *   is not one of the app's own metadata reads), so a probe returns row counts and column names, never rows,
 * - what the probes cost is read back from the capacity events of the Fabric Platform Monitoring accelerator when the app
 *   is connected to it (each query's own cost, seconds after it ran, with FUAM or not), and otherwise from the Capacity
 *   Metrics model, the only other source that keeps hours: with FUAM alone (daily totals) there is nothing to read back,
 *   so the probes are not offered.
 *
 * Everything outside the app is a dependency that tests replace, so the rules below (which capacity, which
 * SKU, when to fall back, how failures are worded) are tested without a network.
 */
import { getClockOffsetMs, getEventsConnection } from '@/lib/flow/events-connection';
import { readAllowance, type ModelAllowance } from '@/lib/flow/allowance';
import { readOperationsFromAccelerator, type EventOperationsRead, type EventsConnection } from '@/lib/flow/events-source';
import { getRayfinClient } from '@/lib/rayfin-client';
import type { Scenario } from '@/lib/planner/types';

import {
  DEFAULT_DAY_CHOICE,
  DEFAULT_SOURCE,
  classifyError,
  connectorExecutor,
  fetchCapacityBaseline,
  listMetricsCapacities,
  readModelOffset,
  resolveCapacity,
  sourceName,
  toBaselineToolResult,
  toFabricSku as plannerSku,
  toPlannerBaseline,
  type BaselineFailure,
  type BaselineSourceId,
  type DayChoice,
  type DaxExecutor,
  type MetricsCapacity,
} from './baseline';
import type { BaselineToolResult, CapacityBaseline, ProbeCostResult } from './contracts';
import {
  createFabricIqCaller,
  findFilterValues,
  findModels,
  inspectModel,
  type FabricIqCall,
} from './fabric-iq';
import {
  buildHeavyQuery,
  buildHourQuery,
  buildOperationsQuery,
  computeProbeCosts,
  parseHeavyRows,
  parseHourRows,
  parseOperationRows,
  probeWindow,
  type HeavyRow,
  type HourRow,
  type OperationRow,
} from './probe-costs';
import { runProbePlan } from './probe-runner';
import { computeProbeCostsFromEvents, eventsProbeWindow } from './probe-events';
import { ProbeGate, buildProbePlan } from './probes';
import type { AdvisorServices, ProbePlanView, ProbeRunSummary } from './services';

/** A capacity as Fabric itself reports it (the Capacity Metrics model's SKU column can be stale). */
export interface FabricCapacity {
  id: string;
  name: string;
  sku: string;
  region: string;
  state: string;
}

export interface LiveDeps {
  executor(source: BaselineSourceId): DaxExecutor;
  /** The capacities Fabric lists for the app owner, or null when that is not allowed or not reachable. */
  fabricCapacities(): Promise<FabricCapacity[] | null>;
  /** Which semantic models the app may read: its allow-list, as the app's own function reports it. */
  allowedModels(): Promise<{ ok: true; allowance: ModelAllowance } | BaselineFailure>;
  /** Fabric IQ calls that return data: finding and inspecting models. */
  inspectCall: FabricIqCall;
  /** Fabric IQ calls that run probe queries: row counts only. */
  probeCall: FabricIqCall;
  /** Whether the app is connected to a Capacity Events accelerator: what the cost of test queries is read back from first. */
  eventsConnection(): Promise<EventsConnection>;
  /** The queries of a model that ran between two moments (ISO 8601 UTC), one record each, from the accelerator. */
  readEventOperations(model: string, fromUtc: string, toUtc: string): Promise<EventOperationsRead>;
  /** How far this browser's clock is ahead of Azure's, in milliseconds (negative when behind); null when it could not be measured. */
  clockOffsetMs(): Promise<number | null>;
  now(): Date;
  /** Hours added to UTC to get the admin's local hour. */
  utcOffsetHours(): number;
  /** The days of the history the admin plans the existing load for, so what the advisor reads is what the screen shows. */
  dayChoice(): DayChoice;
  /** Where the admin has the load and the costs read from, so what the advisor reads is what the screen shows. */
  source(): BaselineSourceId;
}

const DEFAULT_DAYS = 14;
const FALLBACK_CODES: readonly BaselineFailure['code'][] = ['unavailable', 'no-permission', 'no-data'];

/** Why the probes are not offered with FUAM alone: it keeps a total per day, so what a few queries cost cannot be read back from it. */
export const PROBES_NEED_HOURS =
  'Test queries are not offered with FUAM alone: it keeps daily totals, so what a few queries cost cannot be read back from it.';
export const PROBES_NEED_HOURS_REMEDY =
  'Connect the app to the Fabric Platform Monitoring accelerator to read test queries back from its capacity events (the README gives the steps), or type what a query costs.';
/** Why a plan is refused when the model's names were not read in this conversation. */
export const NOT_INSPECTED =
  'The model was not inspected in this conversation, so the app cannot check the names in these queries or measure how they spread over the model. Call inspect_semantic_model for this model first, write the queries from its outline, then plan again.';

async function listFabricCapacities(): Promise<FabricCapacity[] | null> {
  try {
    const client = await getRayfinClient();
    const result = await client.functions.listCapacities.invoke(undefined, { timeoutMs: 30_000 });
    return result.ok ? result.capacities : null;
  } catch {
    return null;
  }
}

export function defaultLiveDeps(): LiveDeps {
  return {
    executor: connectorExecutor,
    fabricCapacities: listFabricCapacities,
    allowedModels: () => readAllowance(),
    inspectCall: createFabricIqCaller(),
    probeCall: createFabricIqCaller({ summaryOnly: true }),
    eventsConnection: getEventsConnection,
    readEventOperations: (model, fromUtc, toUtc) => readOperationsFromAccelerator(model, fromUtc, toUtc),
    clockOffsetMs: getClockOffsetMs,
    now: () => new Date(),
    utcOffsetHours: () => -new Date().getTimezoneOffset() / 60,
    dayChoice: () => DEFAULT_DAY_CHOICE,
    source: () => DEFAULT_SOURCE,
  };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** An ISO 8601 instant moved by some milliseconds; as it was when it is not an instant. */
function shiftInstant(iso: string, ms: number): string {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? new Date(time + ms).toISOString() : iso;
}

type Pick = { ok: true; capacity: MetricsCapacity; sku: string; skuNote: string | null } | BaselineFailure;

/** What a probe or baseline read needs to know about the capacity: which one, and its real size. */
async function chooseCapacity(
  list: MetricsCapacity[],
  fabric: FabricCapacity[] | null,
  nameOrId: string | undefined,
  remembered: { id: string } | null,
  plannedSku: string,
  source: BaselineSourceId
): Promise<Pick> {
  const realSku = (capacity: MetricsCapacity) => fabric?.find((c) => same(c.id, capacity.id))?.sku ?? null;

  let capacity: MetricsCapacity | null = null;
  if (nameOrId?.trim()) {
    const choice = resolveCapacity(list, nameOrId);
    if (!choice.ok) return choice;
    capacity = choice.capacity;
  } else if (remembered) {
    capacity = list.find((c) => same(c.id, remembered.id)) ?? null;
  }
  if (!capacity && fabric) {
    // No name: the active capacity of the planned size, when that is unambiguous.
    const sameSize = list.filter((c) => c.state === 'Active' && realSku(c) !== null && same(realSku(c) ?? '', plannedSku));
    if (sameSize.length === 1) capacity = sameSize[0];
  }
  if (!capacity) {
    const choice = resolveCapacity(list);
    if (!choice.ok) return choice;
    capacity = choice.capacity;
  }

  const confirmed = realSku(capacity);
  const candidate = confirmed ?? capacity.sku;
  const sku = plannerSku(candidate);
  if (!sku) {
    return {
      ok: false,
      code: 'error',
      message: `"${capacity.name}" is a ${candidate || 'capacity of unknown'} size, which the planner does not model.`,
      remedy: 'The planner sizes F SKUs (F2 to F2048). Choose another capacity, or enter the load by hand.',
    };
  }
  return {
    ok: true,
    capacity,
    sku: sku.name,
    skuNote:
      confirmed === null
        ? `Fabric could not confirm the size of ${capacity.name}, so the size recorded by ${sourceName(source)} (${candidate}) was used. If the capacity was resized, correct the SKU in the plan.`
        : null,
  };
}

function toCostFailure(failure: BaselineFailure): ProbeCostResult {
  const code = failure.code === 'no-data' ? 'pending-refresh' : failure.code === 'unavailable' || failure.code === 'no-permission' ? 'unavailable' : 'error';
  return { ok: false, code, message: failure.message, remedy: failure.remedy };
}

function withNotes(result: BaselineToolResult, notes: (string | null)[]): BaselineToolResult {
  if (!result.ok) return result;
  const extra = notes.filter((note): note is string => note !== null);
  if (extra.length === 0) return result;
  return { ...result, caveat: [result.caveat, ...extra].filter(Boolean).join(' ') };
}

function itemCapacityQuery(artifactId: string, source: BaselineSourceId): string {
  const id = artifactId.toUpperCase().replace(/"/g, '');
  if (source === 'fuam') {
    return [
      'EVALUATE',
      'SELECTCOLUMNS(',
      `  FILTER(active_items, active_items[id] = "${id}"),`,
      '  "capacityId", active_items[capacityId],',
      '  "timestamp", active_items[fuam_modified_at]',
      ')',
    ].join('\n');
  }
  return [
    'EVALUATE',
    'SELECTCOLUMNS(',
    `  FILTER(Items, Items[Item Id] = "${id}"),`,
    '  "capacityId", Items[Capacity Id],',
    '  "timestamp", Items[Timestamp]',
    ')',
  ].join('\n');
}

/** The capacity a model runs on, from the item list of the source. Null when it is not listed (yet). */
export async function capacityOfItem(execute: DaxExecutor, artifactId: string, source: BaselineSourceId): Promise<string | null> {
  try {
    const table = await execute(itemCapacityQuery(artifactId, source));
    let best: { id: string; at: number } | null = null;
    for (const row of table.rows) {
      const entries = Object.entries(row);
      const find = (name: string) => entries.find(([key]) => (/\[([^\]]*)\]$/.exec(key)?.[1] ?? key).toLowerCase() === name)?.[1];
      const id = find('capacityid');
      const at = Date.parse(String(find('timestamp') ?? ''));
      if (typeof id === 'string' && id.length > 0 && (best === null || (Number.isFinite(at) ? at : 0) >= best.at)) {
        best = { id, at: Number.isFinite(at) ? at : 0 };
      }
    }
    return best?.id ?? null;
  } catch {
    return null;
  }
}

export function createLiveServices(
  ctx: { getScenario: () => Scenario },
  overrides: Partial<LiveDeps> = {}
): AdvisorServices {
  const deps: LiveDeps = { ...defaultLiveDeps(), ...overrides };
  let remembered: { id: string; name: string } | null = null;
  const plannedSku = () => ctx.getScenario().baseline.currentSku;

  async function readFrom(
    source: BaselineSourceId,
    args: { capacityName?: string; days?: number },
    fabric: FabricCapacity[] | null,
    chosen: { id: string; name: string } | null
  ): Promise<{ failure: BaselineFailure; chosen: { id: string; name: string } | null } | { baseline: CapacityBaseline; skuNote: string | null }> {
    const execute = deps.executor(source);
    const listed = await listMetricsCapacities(execute, source);
    if (!listed.ok) return { failure: listed, chosen };

    // After a failure on the first source the same capacity is looked up in the second, whatever the id's letter case.
    const wanted = chosen?.id ?? args.capacityName;
    const pick = await chooseCapacity(listed.capacities, fabric, wanted, remembered, plannedSku(), source);
    if (!pick.ok) return { failure: pick, chosen };
    const picked = { id: pick.capacity.id, name: pick.capacity.name };

    const result = await fetchCapacityBaseline(
      {
        source,
        capacityId: pick.capacity.id,
        capacityName: pick.capacity.name,
        days: args.days ?? DEFAULT_DAYS,
        utcOffsetHours: deps.utcOffsetHours(),
        currentSku: pick.sku,
        now: deps.now(),
      },
      execute
    );
    if (!result.ok) return { failure: result, chosen: picked };
    remembered = picked;
    return { baseline: result.baseline, skuNote: pick.skuNote };
  }

  /** What the test queries cost, from the operations of the capacity events in the minutes they ran. */
  async function costsFromEvents(plan: ProbePlanView, run: ProbeRunSummary): Promise<ProbeCostResult> {
    // The browser timed the queries and the capacity timed their operations, each with its own clock: the queries are put on
    // the capacity's clock (Azure's) before the window is chosen and before they are matched to their operations.
    const offset = (await deps.clockOffsetMs()) ?? 0;
    const executions = offset === 0 ? run.executions : run.executions.map((e) => ({ ...e, startedAt: shiftInstant(e.startedAt, -offset), endedAt: e.endedAt === null ? null : shiftInstant(e.endedAt, -offset) }));
    const events = eventsProbeWindow(executions);
    if (!events) {
      return {
        ok: false,
        code: 'error',
        message: 'The test queries ran over more time than the app reads from the capacity events at once.',
        remedy: 'Run a smaller plan of test queries.',
        source: 'events',
      };
    }
    const read = await deps.readEventOperations(plan.modelArtifactId, events.fromUtc, events.toUtc);
    if (!read.ok) {
      // Refused: the model is not on the allow-list, or the app has none. Anything else is "could not be read".
      const refused = read.code === 'not-allowed' || read.code === 'not-configured' || read.code === 'bad-request';
      return { ok: false, code: refused ? 'error' : 'unavailable', message: read.message, remedy: null, source: 'events' };
    }
    return computeProbeCostsFromEvents(plan, executions, read.operations, { now: deps.now().getTime() - offset, truncated: read.truncated, clockOffsetMs: offset });
  }

  /** What the test queries cost, from the Capacity Metrics model (hours, or one row each when it has them). */
  async function costsFromMetrics(plan: ProbePlanView, run: ProbeRunSummary, window: { fromUtc: Date; toUtc: Date }): Promise<ProbeCostResult> {
    const execute = deps.executor('capacity-metrics');
    // The model writes its times on its own clock (UTC plus the offset it was set up with).
    const modelOffset = (await readModelOffset(execute)) ?? 0;
    let capacityId = await capacityOfItem(execute, plan.modelArtifactId, 'capacity-metrics');
    if (capacityId === null) {
      const listed = await listMetricsCapacities(execute, 'capacity-metrics');
      if (!listed.ok) return toCostFailure(listed);
      const pick = await chooseCapacity(listed.capacities, await deps.fabricCapacities(), undefined, remembered, plannedSku(), 'capacity-metrics');
      if (!pick.ok) return toCostFailure(pick);
      capacityId = pick.capacity.id;
    }

    let hours: HourRow[];
    try {
      hours = parseHourRows(
        (await execute(buildHourQuery({ capacityId, fromUtc: window.fromUtc, toUtc: window.toUtc, modelOffsetHours: modelOffset }))).rows,
        modelOffset
      );
    } catch (error) {
      return toCostFailure(classifyError(error, 'capacity-metrics'));
    }

    // One row per query is more precise, but that table is often empty outside the report's own drill-through.
    let operations: OperationRow[] | undefined;
    try {
      const from = Date.parse(run.startedAt ?? '') - 60_000;
      const to = Date.parse(run.endedAt ?? '') + 60_000;
      if (Number.isFinite(from) && Number.isFinite(to)) {
        operations = parseOperationRows(
          (await execute(buildOperationsQuery({ capacityId, fromUtc: new Date(from), toUtc: new Date(to), modelOffsetHours: modelOffset }))).rows,
          modelOffset
        );
      }
    } catch {
      operations = undefined;
    }

    // The costly operations around the run list the service's load of an idle model, which is not a cost per query.
    // A failure to read them leaves that one-off in the probe hour, which the caveats say.
    let heavy: HeavyRow[] | undefined;
    try {
      heavy = parseHeavyRows(
        (await execute(buildHeavyQuery({ capacityId, itemIds: [plan.modelArtifactId], fromUtc: window.fromUtc, toUtc: window.toUtc, modelOffsetHours: modelOffset }))).rows,
        modelOffset
      );
    } catch {
      heavy = undefined;
    }

    return computeProbeCosts(plan, run.executions, { operations, hours, controlHours: hours, heavy });
  }

  return {
    async loadBaseline(args) {
      const fabric = await deps.fabricCapacities();
      const source = deps.source();
      const first = await readFrom(source, args, fabric, null);
      if ('baseline' in first) {
        return { result: withNotes(toBaselineToolResult({ ok: true, baseline: first.baseline }, deps.dayChoice()), [first.skuNote]), baseline: first.baseline };
      }

      const failure = first.failure;
      // Only the unsupported source gives way to the supported one, never the other way round: a FUAM that cannot be
      // read is said so, and the admin decides whether to use the Capacity Metrics model. And only a problem with
      // the source justifies another one; "which capacity?" does not.
      if (source === 'capacity-metrics' && FALLBACK_CODES.includes(failure.code)) {
        const second = await readFrom('fuam', args, fabric, first.chosen);
        if ('baseline' in second) {
          const why = failure.code === 'unavailable' ? 'could not be read' : failure.code === 'no-permission' ? 'is not open to you' : 'had no readings';
          const note = `The Capacity Metrics model ${why}, so this comes from FUAM.`;
          return {
            result: withNotes(toBaselineToolResult({ ok: true, baseline: second.baseline }, deps.dayChoice()), [note, second.skuNote]),
            baseline: second.baseline,
          };
        }
        return {
          result: toBaselineToolResult({ ...failure, message: `${failure.message} FUAM was tried as well and had nothing usable.` }),
          baseline: null,
        };
      }
      return { result: toBaselineToolResult(failure), baseline: null };
    },

    baselineToPlanner: (baseline) => toPlannerBaseline(baseline, 'busy', deps.dayChoice()),

    findModels: (request) => findModels(deps.inspectCall, request),
    inspectModel: (request) => inspectModel(deps.inspectCall, request),
    findFilterValues: (request) => findFilterValues(deps.inspectCall, request),

    async buildProbePlan(request, context) {
      // With FUAM alone (daily totals) nothing can be read back: the capacity events of the accelerator, when the app is
      // connected to it, are what the cost of test queries is read from instead.
      if (deps.source() === 'fuam' && (await deps.eventsConnection()).kind !== 'connected') return { ok: false, issues: [PROBES_NEED_HOURS] };
      // Without the model's names the app can neither check the queries nor measure how they spread over the model.
      if (!context?.catalog) return { ok: false, issues: [NOT_INSPECTED] };
      return buildProbePlan(request, new Date(), context);
    },

    runProbePlan(plan: ProbePlanView, hooks): Promise<ProbeRunSummary> {
      return runProbePlan({
        plan,
        call: deps.probeCall,
        gate: new ProbeGate(plan),
        onProgress: hooks.onProgress,
        signal: hooks.signal,
      });
    },

    async readProbeCosts(plan, run): Promise<ProbeCostResult> {
      const window = probeWindow(run.executions);
      if (!window) {
        return {
          ok: false,
          code: 'no-plan',
          message: 'No probe query has run, so there is nothing to measure.',
          remedy: 'Ask the admin to approve a probe plan and let the advisor run it.',
        };
      }

      // The capacity events come first when the app is connected to the accelerator: each query's own cost, a few seconds
      // after it ran. Only a read that failed gives way to the Capacity Metrics app, and only when the admin chose it.
      if ((await deps.eventsConnection()).kind === 'connected') {
        const fromEvents = await costsFromEvents(plan, run);
        if (fromEvents.ok || fromEvents.code !== 'unavailable' || deps.source() === 'fuam') return fromEvents;
      } else if (deps.source() === 'fuam') {
        return { ok: false, code: 'unavailable', message: PROBES_NEED_HOURS, remedy: PROBES_NEED_HOURS_REMEDY };
      }

      const fromMetrics = await costsFromMetrics(plan, run, window);
      return { ...fromMetrics, source: 'capacity-metrics' };
    },
  };
}
