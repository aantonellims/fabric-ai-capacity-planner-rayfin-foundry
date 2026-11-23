import type { BaselineSourceId, DaxExecutor, DaxTable } from '../types';
import type { ModelRow } from './model-rows';

export interface FakeCapacity {
  id: string;
  name: string;
  sku: string;
  region: string;
  state: string;
  deleted?: boolean;
}

export type FakeQueryKind = 'capacities' | 'newest' | 'calendar' | 'offset' | 'day';

export interface FakeModel {
  source: BaselineSourceId;
  capacities?: FakeCapacity[];
  /** Rows by capacity id as stored. FUAM stores upper-case ids and compares them case sensitively. */
  rows?: Record<string, ModelRow[]>;
  /** What the Capacity Metrics calendar probe answers, as `YYYY-MM-DD`. */
  calendarEnd?: string | null;
  /**
   * Capacity Metrics only: the UTC offset the model was set up with, in hours. `rows` stay in UTC, and the model
   * answers on its own clock (UTC plus this offset), as the real one does. FUAM is always UTC.
   */
  utcOffsetHours?: number;
  /** Returns what to throw for a query, or nothing to answer it. */
  fail?: (kind: FakeQueryKind, query: string) => unknown;
  /** Milliseconds every answer takes. */
  latencyMs?: number;
}

export interface FakeExecutor extends DaxExecutor {
  calls: { kind: FakeQueryKind; query: string }[];
  /** Most queries that were waiting for an answer at the same time. */
  readonly maxInFlight: number;
}

function kindOf(query: string): FakeQueryKind {
  if (/^EVALUATE (capacities|Capacities)$/.test(query)) return 'capacities';
  if (query === "EVALUATE 'Selected UTC Offset'") return 'offset';
  if (query.includes('"newest"')) return 'newest';
  if (query.includes('"lastDate"')) return 'calendar';
  return 'day';
}

function quoted(text: string): string[] {
  return [...text.matchAll(/"((?:[^"]|"")*)"/g)].map((match) => match[1].replace(/""/g, '"'));
}

/** The ids a query asks for: the FUAM `IN { ... }` list or the Capacity Metrics parameter list. */
function idsOf(query: string): string[] {
  const list = /\{([^}]*)\}/.exec(query);
  return list ? quoted(list[1]) : [];
}

function dayOf(query: string): string {
  const match = /DATE\((\d+), (\d+), (\d+)\)/.exec(query);
  if (!match) throw new Error('The query has no DATE().');
  const [, year, month, day] = match;
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/** A DAX `DATE(y, m, d)` or `DATE(y, m, d) + TIME(h, m, s)` literal as milliseconds, reading its fields as UTC. */
function literalMs(literal: string): number {
  const match = /DATE\((\d+), (\d+), (\d+)\)(?: \+ TIME\((\d+), (\d+), (\d+)\))?/.exec(literal);
  if (!match) throw new Error(`Not a date literal: ${literal}`);
  const [, y, mo, d, h, mi, s] = match;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h ?? 0), Number(mi ?? 0), Number(s ?? 0));
}

/** The span of the model's own clock a Capacity Metrics day query asks for: its date filter or its timepoint range. */
function clockSpan(query: string): { from: number; to: number } {
  const bounds = [...query.matchAll(/Timepoints\[Timepoint\] (?:>=|<) (DATE\(\d+, \d+, \d+\)(?: \+ TIME\(\d+, \d+, \d+\))?)/g)];
  if (bounds.length === 2) return { from: literalMs(bounds[0][1]), to: literalMs(bounds[1][1]) };
  if (!/Timepoints\[Date\] = DATE\(/.test(query)) throw new Error('The query has neither a Timepoints[Date] nor a Timepoints[Timepoint] filter.');
  const from = Date.parse(`${dayOf(query)}T00:00:00Z`);
  return { from, to: from + 86_400_000 };
}

function table(rows: Record<string, unknown>[]): DaxTable {
  return { columns: rows.length > 0 ? Object.keys(rows[0]) : [], rows };
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Answers the baseline queries from memory, reading the same text the real models receive. A query the
 * library builds wrongly (no date, no ids) fails here instead of returning something plausible.
 */
export function createFakeExecutor(model: FakeModel): FakeExecutor {
  const calls: FakeExecutor['calls'] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const answer = (kind: FakeQueryKind, query: string): DaxTable => {
    if (kind === 'capacities') {
      return table(
        (model.capacities ?? []).map((capacity) =>
          model.source === 'fuam'
            ? {
                'capacities[capacityUserAccessRight]': 'Admin',
                'capacities[displayName]': capacity.name,
                'capacities[CapacityId]': capacity.id,
                'capacities[region]': capacity.region,
                'capacities[sku]': capacity.sku,
                'capacities[state]': capacity.state,
                'capacities[fuam_deleted]': capacity.deleted === true,
              }
            : {
                'Capacities[Capacity Id]': capacity.id,
                'Capacities[State]': capacity.state,
                'Capacities[Source]': 0,
                'Capacities[Region without default]': capacity.region,
                'Capacities[Capacity name]': capacity.name,
                'Capacities[SKU]': capacity.sku,
                'Capacities[Owners]': 'System Administrator',
                'Capacities[Region]': 'Default',
              }
        )
      );
    }

    if (kind === 'calendar') {
      return table(model.calendarEnd ? [{ '[lastDate]': `${model.calendarEnd}T00:00:00`, '[lastTimepoint]': null }] : [{ '[lastDate]': null, '[lastTimepoint]': null }]);
    }

    if (kind === 'offset') {
      return table([{ 'Selected UTC Offset[SelectedUTCOffset]': String(model.utcOffsetHours ?? 0) }]);
    }

    const stored = idsOf(query).flatMap((id) => model.rows?.[id] ?? []);
    if (kind === 'newest') {
      const newest = stored.reduce<string | null>(
        (best, row) => (best === null || row.Timepoint > best ? row.Timepoint : best),
        null
      );
      return table([{ '[newest]': newest }]);
    }

    if (model.source === 'capacity-metrics') {
      const offsetMs = Math.round((model.utcOffsetHours ?? 0) * 60) * 60_000;
      const { from, to } = clockSpan(query);
      return table(
        stored.flatMap((row) => {
          const onModelClock = Date.parse(`${row.Timepoint}Z`) + offsetMs;
          return onModelClock >= from && onModelClock < to
            ? [
                {
                  'Timepoints[Timepoint]': new Date(onModelClock).toISOString().slice(0, 19),
                  '[bg]': row.bg,
                  '[int]': row.int,
                  '[cu]': row.cu,
                  '[delay]': row.delay,
                },
              ]
            : [];
        })
      );
    }

    const day = dayOf(query);
    return table(
      stored
        .filter((row) => row.Timepoint.startsWith(day))
        .map((row) => ({
          '[Timepoint]': row.Timepoint,
          '[bg]': row.bg,
          '[int]': row.int,
          '[cu]': row.cu,
          '[delay]': row.delay,
          '[rej]': row.rej,
          '[bgRej]': row.bgRej,
        }))
    );
  };

  const executor = (async (query: string, signal?: AbortSignal) => {
    const kind = kindOf(query);
    calls.push({ kind, query });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await wait(model.latencyMs ?? 0, signal);
      const failure = model.fail?.(kind, query);
      if (failure !== undefined) throw failure;
      return answer(kind, query);
    } finally {
      inFlight -= 1;
    }
  }) as FakeExecutor;

  executor.calls = calls;
  Object.defineProperty(executor, 'maxInFlight', { get: () => maxInFlight });
  return executor;
}
