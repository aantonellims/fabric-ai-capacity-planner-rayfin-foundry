/**
 * What a capacity already spends on questions, so the cost of a query can start from measurements instead of
 * assumptions. It is read from FUAM, which keeps a total per item, operation and day (the default), or from the
 * Capacity Metrics model's hourly item table (not supported by Microsoft, and only when the admin chooses it).
 * Everything below describes the hourly table; what FUAM changes is said in `readFuamCostHistory`: a day's total
 * instead of an hour's, so the average of all the operations, a P95 of the days' averages (what a query cost on a
 * costly day, not the cost of the 95th-percentile query), and a day (or a few) that holds most of the queries, with
 * none of the figures that need each query.
 *
 * - **DAX queries**: the operation `Query` on the semantic model, interactive. This is what the forecast counts:
 *   the average cost of one query on the model.
 * - **Data agent**: the operation `AI Query` on items of kind LlmPlugin, billed by the token as a background
 *   operation (docs: 100 CU-s per 1K input tokens, 10 cached, 400 per 1K output; the DAX the agent runs is billed
 *   separately as `Query` on the model). Each `AI Query` operation is a billing row: the figure read here is the cost of a
 *   billing row (the mean CU-s of an operation), never of a question or a request, because one question can leave several
 *   rows and no source read here counts questions. It is kept as a reference: the plan takes a cost per question from it only
 *   with the billing rows a question leaves, which the admin gives (`agentFromRows`), and the agents of a capacity are not
 *   the ones of the model being planned.
 *
 * The hourly table holds a count and a CU total per item, operation and hour, not one row per operation. The mean
 * cost of an operation is exact; its spread is only seen through the hourly means, which is why a measured average
 * is given a fixed tail (see `DAX_TAIL`) and why probes remain the way to measure it. The item history table lists
 * the costly queries one by one (a few percent of them, most of the CU seconds): it gives the costliest query
 * exactly, and is read apart, so a model or capacity it cannot be read for only loses that figure. The history
 * mixes every kind of traffic on the model (reports, XMLA, tests), and a test run can be most of it in a few hours,
 * so a `burst` says when the average rests on one. The table holds about two weeks, and a paused capacity leaves
 * gaps, so a sample can be thin: `sufficiency` says so.
 *
 * The hourly table counts every operation, among them those the Capacity Metrics app attributes to no user, which
 * cost next to nothing (692 on one model on one evening, 72% of its queries, 0 CU seconds: FUAM's count for the same
 * day shows the capacity was throttling and rejected 692 queries of that model, which never started). The app does
 * not say why they have no user: answers from a cache and work the service started are both possible, and it has no
 * cache flag. They are not queries anyone is known to have run, and counted they would pull the average down to a
 * third of what the queries people ran cost, so they are read apart (`WithoutUser`, from the daily item history) and
 * left out of every figure. A cached answer that the app attributes to a user stays in.
 *
 * FUAM keeps the outcome of each operation apart (success, failed, cancelled, rejected, invalid). Fabric documents a
 * rejected operation as one that never started, so the average is over the operations that ran (`executedOf`), and
 * the rejected and invalid ones are said apart (`Outcomes`). `XMLA Read Operation` is another interactive operation,
 * kept apart from `Query`: its figures are read too (`xmla`, `reads`), and the plan counts them only when asked.
 */
import {
  classifyError,
  readModelOffset,
  type BaselineFailure,
  type BaselineSourceId,
  type DaxExecutor,
} from '@/lib/advisor/baseline';
import { isCapacityId } from '@/lib/advisor/baseline/queries';
import {
  buildHeavyQuery,
  buildHourQuery,
  buildNoUserQuery,
  firstWholeDay,
  HEAVY_ROW_LIMIT,
  parseHeavyRows,
  parseHourRows,
  parseNoUserRows,
  type HeavyRow,
  type HourRow,
  type NoUserRow,
} from '@/lib/advisor/probe-costs';
import { daxFromMean } from '@/lib/planner/dax-cost';
import type { ParametricProfile } from '@/lib/planner/types';

export const AGENT_OPERATION = 'AI Query';
export const QUERY_OPERATION = 'Query';
/** DAX queries and discovery calls sent to the XMLA endpoint (SSMS, DAX Studio, notebooks, custom applications, tools): interactive too, but under their own name. */
export const XMLA_OPERATION = 'XMLA Read Operation';
export const HISTORY_DAYS = 14;

/** Fewer data agent billing rows (`AI Query` operations) than this are too few to take as a typical cost of a row. */
export const MIN_AGENT_REQUESTS = 20;
/** Fewer DAX queries than this are too few to take as the cost of a model's query. */
export const MIN_QUERIES = 30;

/** An hour needs at least this many queries, and this many times those of a usual hour, to count as part of a burst. */
export const BURST_MIN_QUERIES = 50;
export const BURST_FACTOR = 5;
/** A burst holds at least this share of all the queries. */
export const BURST_SHARE = 0.5;
/** A burst costs a query this many times less (or more) than the rest does, or it does not change the average much. */
export const BURST_COST_RATIO = 2;

/** The costly-query read is a convenience: it is given up after this long, and the hourly totals stand without it. */
export const HEAVY_TIMEOUT_MS = 30_000;
/** The read of the operations with no user is one too: without it every operation is counted, as the hourly table does. */
export const NO_USER_TIMEOUT_MS = 30_000;
/** The costly queries cannot add up to more than the hourly totals, give or take rounding. */
const HEAVY_TOLERANCE = 1.05;

const HOUR_MS = 3_600_000;

/**
 * A short spell (an hour or a few, or with FUAM a day or a few) that holds most of the queries of a model and costs
 * them very differently from the rest. It is queries that ran together, typically a test script: it has nothing to
 * do with Fabric's own “bursting” (a capacity using more CU for a while), which does not change what a query costs.
 * The screen therefore never calls it a burst.
 */
export interface Burst {
  /** What `hours` counts: the Capacity Metrics app keeps hours, FUAM keeps days (so a burst is a day, or a few). */
  unit: 'hour' | 'day';
  /** Hours (or days, see `unit`) with queries that make up the burst. */
  hours: number;
  queries: number;
  /** Share of all the queries of the window. */
  share: number;
  /** The first hour (or day) of the burst, in UTC. */
  fromUtc: string;
  /** Average CU seconds of a query inside the burst, and of the others. */
  meanInside: number;
  meanOutside: number;
  /** The queries outside it. */
  outsideQueries: number;
}

/**
 * The costly queries of a model, the ones the Capacity Metrics app lists one by one (about 2.7 CU seconds and
 * more). They are few and carry most of the cost, so they show how heavy the heaviest queries are. They are not
 * all the queries: the hourly totals count those.
 */
export interface HeavyQueries {
  count: number;
  cuSeconds: number;
  mean: number;
  /** The costliest, and when it started (UTC). */
  max: number;
  maxAtUtc: string;
  /** The cheapest listed: the app lists none below it. */
  min: number;
  /** False when the list was cut at the read limit, so the count and the total are lower bounds. */
  complete: boolean;
  /**
   * What the 95th-percentile query costs, when the list reaches that far: the costly queries are at least 5% of the
   * queries, so the query that 95 in 100 do not exceed is among them. Null when they are fewer, or the list was cut.
   */
  p95: number | null;
}

/**
 * Operations of a model that the Capacity Metrics app attributes to no user, for a reason it does not record
 * (answers from a cache or work the service started). They are counted by the hourly table, cost next to nothing,
 * and are left out of the figures of `Usage`.
 */
export interface WithoutUser {
  operations: number;
  cuSeconds: number;
}

/**
 * How the operations of a window ended, when the source says (FUAM does, by day). The figures count the ones that
 * ran. An operation that was rejected (the capacity was throttling) or invalid never started: it cost nothing, and
 * counting it would pull the average cost of a query down.
 */
export interface Outcomes {
  /** Every operation the source counted. */
  requested: number;
  /** The ones that ran: they succeeded, failed or were cancelled. A failed query used capacity too, so it stays in. */
  executed: number;
  failed: number;
  cancelled: number;
  /** The capacity turned them away while it was throttling interactive requests. */
  rejected: number;
  invalid: number;
}

/** One day of a FUAM total (UTC): what the day's rows of an operation add up to. */
export interface DayFigures {
  /** `YYYY-MM-DD`. */
  day: string;
  /** The operations that ran. */
  operations: number;
  /** The operations that never started: rejected by the capacity, or invalid. */
  neverStarted: number;
  cuSeconds: number;
}

export interface Usage {
  /** Operations in the window that the figures count: data agent billing rows (`AI Query` operations), or DAX queries run by someone. */
  operations: number;
  cuSeconds: number;
  /** Hours with at least one operation (days, for FUAM: see `grain`). */
  hours: number;
  /** What `hours` counts and the figures below are taken over: the Capacity Metrics app keeps hours, FUAM keeps days. */
  grain?: 'hour' | 'day';
  /** FUAM: the days behind the figures, oldest first. */
  days?: DayFigures[];
  /** CU seconds per operation over the whole window. Null when there were none. */
  mean: number | null;
  /** Median and P95 of the hourly means (the daily means, for FUAM), weighted by operations. Null when there were none. */
  median: number | null;
  p95: number | null;
  /** The hour whose operations cost the most each on average. Null when there were none. */
  heaviestHour: { hourUtc: string; operations: number; mean: number } | null;
  firstHourUtc: string | null;
  lastHourUtc: string | null;
  /** The spell that holds most of the operations, when there is one. */
  burst: Burst | null;
  /** The costly queries of a model, read apart from the hourly totals. Null when not read, or when there were none. */
  heavy: HeavyQueries | null;
  /** The operations with no user that were left out, when the daily item history shows some. */
  withoutUser: WithoutUser | null;
  /** How the operations ended, when the source says. `operations` is `outcomes.executed`. */
  outcomes?: Outcomes;
  /** The most distinct users the source saw in one day, when it says. */
  usersPerDay?: number;
}

export interface AgentUse extends Usage {
  itemId: string;
  name: string;
}

/**
 * The days of the history that a figure is limited to: the days the admin picked in step 2, so the cost of a query
 * is read from the days the load is. FUAM keeps its totals by UTC day, and a picked day is a day on the admin's clock,
 * so each picked day is matched to the UTC day with the same date.
 */
export interface HistoryScope {
  /** The days in words, as the picker says them: "Thu 12 Nov", "10 working days (Mon 2 Nov to Fri 13 Nov)". */
  label: string;
  /** The days, as "2026-11-12", oldest first. */
  dates: string[];
  /** Hours added to UTC to get the admin's clock. */
  offsetHours: number;
}

export interface CostHistory {
  window: { fromUtc: string; toUtc: string; days: number };
  /** Every data agent with requests in the window, the busiest first. */
  agents: AgentUse[];
  /** All of them together. */
  agent: Usage;
  /** The DAX queries (`Query`) of each asked-for model, by model id in lower case. */
  queries: Record<string, Usage>;
  /** FUAM: the XMLA reads of each asked-for model, and all its interactive reads (`Query` and XMLA together). Not read from the Capacity Metrics app. */
  xmla?: Record<string, Usage>;
  reads?: Record<string, Usage>;
  /** FUAM: the daily rows each model's figures were made from, so `scopeHistory` can make them again for some of the days. */
  rows?: Record<string, HourRow[]>;
  /** The days the models' figures are limited to, when `scopeHistory` limited them. Absent: every day of the window. */
  scope?: HistoryScope;
}

function weightedQuantile(points: { value: number; weight: number }[], q: number): number | null {
  const total = points.reduce((sum, p) => sum + p.weight, 0);
  if (total <= 0) return null;
  const sorted = [...points].sort((a, b) => a.value - b.value);
  let seen = 0;
  for (const point of sorted) {
    seen += point.weight;
    if (seen >= q * total) return point.value;
  }
  return sorted[sorted.length - 1].value;
}

interface HourTotal {
  operations: number;
  cuSeconds: number;
}

/** The operations of each hour added up, by the hour's start. */
function perHourOf(active: Pick<HourRow, 'hourStartUtc' | 'operations' | 'cuSeconds'>[]): Map<string, HourTotal> {
  const perHour = new Map<string, HourTotal>();
  for (const row of active) {
    const hour = perHour.get(row.hourStartUtc) ?? { operations: 0, cuSeconds: 0 };
    perHour.set(row.hourStartUtc, { operations: hour.operations + row.operations, cuSeconds: hour.cuSeconds + row.cuSeconds });
  }
  return perHour;
}

/**
 * The few hours that hold most of the operations, when they cost an operation very differently from the others:
 * typically a test run, whose cheap or costly operations would drag the average away from real use. An hour is
 * part of it when it has far more operations than the usual one. It needs enough operations outside it to say
 * what they cost, so a model used only in that spell has none.
 */
function burstOf(perHour: Map<string, HourTotal>): Burst | null {
  const counts = [...perHour.values()].map((hour) => hour.operations).sort((a, b) => a - b);
  if (counts.length < 2) return null;
  const usual = counts[Math.floor((counts.length - 1) / 2)];
  const threshold = Math.max(BURST_MIN_QUERIES, BURST_FACTOR * usual);

  const inside = [...perHour.entries()].filter(([, hour]) => hour.operations >= threshold);
  if (inside.length === 0) return null;
  const operations = counts.reduce((sum, count) => sum + count, 0);
  const cuSeconds = [...perHour.values()].reduce((sum, hour) => sum + hour.cuSeconds, 0);
  const insideOperations = inside.reduce((sum, [, hour]) => sum + hour.operations, 0);
  const insideCu = inside.reduce((sum, [, hour]) => sum + hour.cuSeconds, 0);
  const outsideOperations = operations - insideOperations;
  if (insideOperations / operations < BURST_SHARE || outsideOperations < MIN_QUERIES) return null;

  const meanInside = insideCu / insideOperations;
  const meanOutside = (cuSeconds - insideCu) / outsideOperations;
  const lower = Math.min(meanInside, meanOutside);
  const higher = Math.max(meanInside, meanOutside);
  if (higher < BURST_COST_RATIO * lower) return null;

  return {
    unit: 'hour',
    hours: inside.length,
    queries: insideOperations,
    share: insideOperations / operations,
    fromUtc: inside.map(([hour]) => hour).sort()[0],
    meanInside,
    meanOutside,
    outsideQueries: outsideOperations,
  };
}

/**
 * The figures of the hour rows of one operation. `without` is the operations of the window that have no user: the
 * hourly table counts them, and they are taken out of the count and of the total, so the mean is the cost of an
 * operation someone started. The hourly table cannot say which hours hold them, so they are taken out of the
 * cheapest hours first (they cost next to nothing): the hour-by-hour figures (median, P95 of the hourly means, the
 * heaviest hour, a burst) are read from what is left.
 *
 * Rows that say how their operations ended (FUAM) are counted by the operations that ran: see `executedOf`.
 */
export function usageOf(rows: HourRow[], without: WithoutUser | null = null): Usage {
  const active = rows.map((row) => ({ ...row, operations: executedOf(row) })).filter((row) => row.operations > 0);
  const allOperations = active.reduce((sum, row) => sum + row.operations, 0);
  const allCuSeconds = active.reduce((sum, row) => sum + row.cuSeconds, 0);
  const drop = {
    operations: without ? Math.min(Math.max(Math.round(without.operations), 0), allOperations) : 0,
    cuSeconds: without ? Math.min(Math.max(without.cuSeconds, 0), allCuSeconds) : 0,
  };

  const hours = active.map((row) => ({ hourStartUtc: row.hourStartUtc, operations: row.operations, cuSeconds: row.cuSeconds }));
  let left = drop.operations;
  for (const hour of [...hours].sort((a, b) => a.cuSeconds / a.operations - b.cuSeconds / b.operations || a.hourStartUtc.localeCompare(b.hourStartUtc))) {
    if (left <= 0) break;
    const take = Math.min(hour.operations, left);
    hour.operations -= take;
    hour.cuSeconds = Math.max(hour.cuSeconds - (drop.cuSeconds * take) / drop.operations, 0);
    left -= take;
  }
  const kept = hours.filter((hour) => hour.operations > 0);

  const operations = allOperations - drop.operations;
  const cuSeconds = allCuSeconds - drop.cuSeconds;
  const means = kept.map((hour) => ({ value: hour.cuSeconds / hour.operations, weight: hour.operations }));
  const hourStarts = kept.map((hour) => hour.hourStartUtc).sort();
  const perHour = perHourOf(kept);
  let heaviestHour: Usage['heaviestHour'] = null;
  for (const [hourUtc, hour] of [...perHour.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const mean = hour.cuSeconds / hour.operations;
    if (heaviestHour === null || mean > heaviestHour.mean) heaviestHour = { hourUtc, operations: hour.operations, mean };
  }
  const outcomes = outcomesOf(rows);
  const users = rows.filter((row) => row.users !== undefined).map((row) => row.users as number);
  return {
    operations,
    cuSeconds,
    hours: perHour.size,
    mean: operations > 0 ? cuSeconds / operations : null,
    median: weightedQuantile(means, 0.5),
    p95: weightedQuantile(means, 0.95),
    heaviestHour,
    firstHourUtc: hourStarts[0] ?? null,
    lastHourUtc: hourStarts[hourStarts.length - 1] ?? null,
    burst: burstOf(perHour),
    heavy: null,
    withoutUser: drop.operations > 0 ? { operations: drop.operations, cuSeconds: drop.cuSeconds } : null,
    ...(outcomes ? { outcomes } : {}),
    ...(users.length > 0 ? { usersPerDay: Math.max(...users) } : {}),
  };
}

/**
 * The operations of a row that ran. FUAM counts every operation of an item on a day, among them those the capacity
 * rejected while it was throttling: they never started and cost nothing, so counting them pulls the cost of a query
 * down (692 of the 838 queries of one model over two weeks were rejections: 0.27 CU-s a query instead of the 1.50 the
 * other 146 cost). Failed and cancelled operations ran and used capacity, so they stay in. A row that says nothing
 * about how its operations ended (the Capacity Metrics app's hourly table) counts them all.
 */
export function executedOf(row: Pick<HourRow, 'operations' | 'outcomes'>): number {
  const { operations, outcomes } = row;
  if (!outcomes) return operations;
  const ran = outcomes.success + outcomes.failed + outcomes.cancelled;
  // The statuses of a day can add up to a few more than its operations (one seen twice): never more than the operations.
  return Math.min(operations, Math.max(ran, operations - outcomes.rejected - outcomes.invalid, 0));
}

/** How the operations of the rows ended, or undefined when the source does not say. */
function outcomesOf(rows: readonly HourRow[]): Outcomes | undefined {
  if (!rows.some((row) => row.outcomes)) return undefined;
  const total = (pick: (row: HourRow) => number) => rows.reduce((sum, row) => sum + pick(row), 0);
  return {
    requested: total((row) => row.operations),
    executed: total(executedOf),
    failed: total((row) => row.outcomes?.failed ?? 0),
    cancelled: total((row) => row.outcomes?.cancelled ?? 0),
    rejected: total((row) => row.outcomes?.rejected ?? 0),
    invalid: total((row) => row.outcomes?.invalid ?? 0),
  };
}

/**
 * The costly queries of one model as figures, or null when there are none or they do not fit the hourly totals:
 * the two are reads of one table, so the list cannot hold more queries or more CU seconds than the hours do, and
 * one that does was read wrongly.
 */
export function heavyOf(rows: HeavyRow[], usage: Usage): HeavyQueries | null {
  if (rows.length === 0) return null;
  const cuSeconds = rows.reduce((sum, row) => sum + row.cuSeconds, 0);
  if (rows.length > usage.operations || cuSeconds > usage.cuSeconds * HEAVY_TOLERANCE + 1) return null;
  const costliest = rows.reduce((top, row) => (row.cuSeconds > top.cuSeconds ? row : top));
  const complete = rows.length < HEAVY_ROW_LIMIT;
  // The query at this place from the top is the one 95 in 100 do not exceed.
  const rank = Math.floor(0.05 * usage.operations) + 1;
  const byCost = [...rows].sort((a, b) => b.cuSeconds - a.cuSeconds);
  return {
    count: rows.length,
    cuSeconds,
    mean: cuSeconds / rows.length,
    max: costliest.cuSeconds,
    maxAtUtc: costliest.startUtc,
    min: rows.reduce((low, row) => Math.min(low, row.cuSeconds), Number.POSITIVE_INFINITY),
    complete,
    p95: complete && rows.length >= rank ? byCost[rank - 1].cuSeconds : null,
  };
}

/** The data agent rows (`AI Query`) grouped by agent, the busiest agent first, and all of them together. */
export function summarizeAgents(rows: HourRow[]): { agents: AgentUse[]; agent: Usage } {
  const matching = rows.filter((row) => row.operation.trim().toLowerCase() === AGENT_OPERATION.toLowerCase());
  const byItem = new Map<string, HourRow[]>();
  for (const row of matching) {
    const id = row.itemId.toLowerCase();
    byItem.set(id, [...(byItem.get(id) ?? []), row]);
  }
  const agents = [...byItem.entries()]
    .map(([itemId, itemRows]) => ({
      itemId,
      name: itemRows.find((row) => row.itemName)?.itemName ?? itemId,
      ...usageOf(itemRows),
    }))
    .filter((agent) => agent.operations > 0)
    .sort((a, b) => b.operations - a.operations || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  return { agents, agent: usageOf(matching) };
}

/** The rows of the operations in `names`, whatever their letter case. */
function rowsOf(rows: readonly HourRow[], names: readonly string[]): HourRow[] {
  const wanted = names.map((name) => name.trim().toLowerCase());
  return rows.filter((row) => wanted.includes(row.operation.trim().toLowerCase()));
}

/** The reads (the operations in `names`) among the rows of one model, less the operations with no user, when they are known. */
export function summarizeReads(rows: HourRow[], names: readonly string[], without: WithoutUser | null = null): Usage {
  return usageOf(rowsOf(rows, names), without);
}

/** The DAX queries (`Query`) among the rows of one model, less the operations with no user, when they are known. */
export function summarizeQueries(rows: HourRow[], without: WithoutUser | null = null): Usage {
  return summarizeReads(rows, [QUERY_OPERATION], without);
}

/** The operations with no user of one model, in the days a window holds whole, or null when there are none. */
export function withoutUserOf(rows: readonly NoUserRow[] | null, itemId: string, fromDay: string): WithoutUser | null {
  const mine = (rows ?? []).filter((row) => row.itemId === itemId.toLowerCase() && row.day >= fromDay);
  if (mine.length === 0) return null;
  return {
    operations: mine.reduce((sum, row) => sum + row.operations, 0),
    cuSeconds: mine.reduce((sum, row) => sum + row.cuSeconds, 0),
  };
}

/* ----------------------------------------------------------------------------------------- *
 * FUAM: daily totals
 * ----------------------------------------------------------------------------------------- */

const FUAM_DAYS = 'capacity_metrics_by_item_by_operation_by_day';
const DAY_MS = 24 * HOUR_MS;

/** An id as a DAX string literal. Only what an id is made of gets through, so nothing can end the string. */
function idLiteral(id: string): string {
  const text = id.trim();
  if (!isCapacityId(text)) throw new RangeError('That is not a valid id');
  return `"${text}"`;
}

/** FUAM keeps ids in upper case; the Fabric API gives lower case. Both spellings are asked for. */
const idList = (ids: readonly string[]): string =>
  `{ ${[...new Set(ids.flatMap((id) => [id.trim().toUpperCase(), id.trim().toLowerCase()]))].map(idLiteral).join(', ')} }`;

/**
 * FUAM: one row per item, operation and day of one capacity, in the shape of an hour row (the “hour” is the start of
 * the day). FUAM adds up what the Capacity Metrics app records, a day at a time: the number of operations, how they
 * ended (succeeded, failed, cancelled, rejected, invalid), their CU seconds and the users of the day, with no row per
 * query. `fromUtc` is the first day, `toUtc` the day after the last.
 *
 * Read live on 2026-11-16 on a test capacity: `Query` on one semantic model, 3 to 14 November, 838
 * operations of which 692 were rejected, and 226.6 CU seconds; `XMLA Read Operation` on the same model, 3,047
 * operations and 2,132 CU seconds; `AI Query`, 205 operations and 899,830 CU seconds on the capacity.
 */
export function buildFuamDayQuery(opts: {
  capacityId: string;
  fromUtc: Date;
  toUtc: Date;
  itemIds?: readonly string[];
  operations: readonly string[];
}): string {
  if (!Number.isFinite(opts.fromUtc.getTime()) || !Number.isFinite(opts.toUtc.getTime()) || opts.fromUtc.getTime() >= opts.toUtc.getTime()) {
    throw new RangeError('The window needs a first day before its end');
  }
  if (opts.operations.length === 0) throw new RangeError('operations needs at least one name');
  if (opts.itemIds !== undefined && opts.itemIds.length === 0) throw new RangeError('itemIds needs at least one id');
  const t = FUAM_DAYS;
  const day = (date: Date) => `DATE(${date.getUTCFullYear()}, ${date.getUTCMonth() + 1}, ${date.getUTCDate()})`;
  const operation = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const conditions = [
    `${t}[CapacityId] IN ${idList([opts.capacityId])}`,
    `${t}[Date] >= ${day(opts.fromUtc)}`,
    `${t}[Date] < ${day(opts.toUtc)}`,
    `${t}[OperationName] IN { ${opts.operations.map(operation).join(', ')} }`,
    ...(opts.itemIds ? [`${t}[ItemId] IN ${idList(opts.itemIds)}`] : []),
  ];
  return [
    'EVALUATE',
    'SELECTCOLUMNS(',
    '  FILTER(',
    `    ${t},`,
    `    ${conditions.join('\n      && ')}`,
    '  ),',
    `  "itemId", ${t}[ItemId],`,
    `  "itemName", LOOKUPVALUE(active_items[name], active_items[id], ${t}[ItemId]),`,
    `  "operation", ${t}[OperationName],`,
    `  "hourStartUtc", ${t}[Date],`,
    `  "cuSeconds", ${t}[TotalCUs],`,
    `  "operations", ${t}[OperationCount],`,
    `  "durationSeconds", ${t}[DurationInSec],`,
    `  "success", ${t}[SuccessOperationCount],`,
    `  "failed", ${t}[FailureOperationCount],`,
    `  "cancelled", ${t}[CancelledOperationCount],`,
    `  "rejected", ${t}[RejectedOperationCount],`,
    `  "invalid", ${t}[InvalidOperationCount],`,
    `  "users", ${t}[UserCount],`,
    '  "p50DurationMs", 0,',
    '  "p90DurationMs", 0,',
    '  "avgDurationMs", 0',
    ')',
    'ORDER BY [hourStartUtc], [itemId], [operation]',
  ].join('\n');
}

/** FUAM's P95 is read from the daily means: with fewer days than this it is hardly more than the costliest day, so it is not given. */
export const MIN_P95_DAYS = 5;

/** The days behind a FUAM figure: the rows of one or more operations added up by day, oldest first. */
function daysOf(rows: readonly HourRow[]): DayFigures[] {
  const byDay = new Map<string, DayFigures>();
  for (const row of rows) {
    const day = row.hourStartUtc.slice(0, 10);
    const figures = byDay.get(day) ?? { day, operations: 0, neverStarted: 0, cuSeconds: 0 };
    figures.operations += executedOf(row);
    figures.neverStarted += (row.outcomes?.rejected ?? 0) + (row.outcomes?.invalid ?? 0);
    figures.cuSeconds += row.cuSeconds;
    byDay.set(day, figures);
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * What daily totals can say about a usage: the number of operations that ran, their CU seconds and the average, over
 * every operation of the kind whoever sent it. They cannot say what one query costs, how the costs spread, or who ran
 * them, so there is no median, no heaviest query and no operations with no user: those figures belong to sources that
 * keep each query. They can still show a day, or a few, that holds most of the queries that ran at a very different
 * cost from the rest, which is the burst read by the day, and what a query cost on a costly day: the 95th percentile
 * of the days' averages, weighted by queries, which is only given for enough days (`MIN_P95_DAYS`). It is not the
 * cost of the 95th-percentile query: a day's average hides the spread within the day. With `rows`, the days behind the
 * figures are kept so the screen can show where they come from.
 */
function fromDays(usage: Usage, rows?: readonly HourRow[]): Usage {
  return {
    ...usage,
    grain: 'day',
    ...(rows ? { days: daysOf(rows) } : {}),
    median: null,
    p95: rows && usage.hours >= MIN_P95_DAYS ? usage.p95 : null,
    heaviestHour: null,
    burst: usage.burst === null ? null : { ...usage.burst, unit: 'day' },
    heavy: null,
    withoutUser: null,
  };
}

/** The figures of one model's FUAM rows: its queries, its XMLA reads and all its interactive reads. */
export function fuamFigures(rows: readonly HourRow[]): { queries: Usage; xmla: Usage; reads: Usage } {
  const of = (names: string[]) => fromDays(summarizeReads([...rows], names), rowsOf(rows, names));
  return { queries: of([QUERY_OPERATION]), xmla: of([XMLA_OPERATION]), reads: of([QUERY_OPERATION, XMLA_OPERATION]) };
}

/**
 * The history with its models' figures made again from the days in `scope` alone: the same arithmetic as the read, over
 * fewer days, so the average is those days' CU seconds over their queries, and the P95 by day is only given when they
 * are at least `MIN_P95_DAYS` with queries. The data agents stay over every day: they are the capacity's, and a few days
 * of them are too few to say what an agent costs. Without a scope, or without the rows (only FUAM keeps them: the
 * Capacity Metrics app's figures are read over every day), the history is returned as it is.
 */
export function scopeHistory(history: CostHistory, scope: HistoryScope | null): CostHistory {
  if (scope === null || history.rows === undefined) return history;
  const keep = new Set(scope.dates);
  const queries: Record<string, Usage> = { ...history.queries };
  const xmla: Record<string, Usage> = { ...history.xmla };
  const reads: Record<string, Usage> = { ...history.reads };
  for (const [id, rows] of Object.entries(history.rows)) {
    const figures = fuamFigures(rows.filter((row) => keep.has(row.hourStartUtc.slice(0, 10))));
    queries[id] = figures.queries;
    xmla[id] = figures.xmla;
    reads[id] = figures.reads;
  }
  return { ...history, queries, xmla, reads, scope };
}

async function readFuamCostHistory(opts: {
  execute: DaxExecutor;
  capacityId: string;
  modelIds: string[];
  now: Date;
  days?: number;
  signal?: AbortSignal;
}): Promise<{ ok: true; history: CostHistory } | BaselineFailure> {
  const { execute, capacityId, signal } = opts;
  const days = Math.min(Math.max(Math.round(opts.days ?? HISTORY_DAYS), 1), 28);
  // The window ends with today (FUAM holds the days it has loaded), and starts `days` days before the day after it.
  const toUtc = new Date(Date.UTC(opts.now.getUTCFullYear(), opts.now.getUTCMonth(), opts.now.getUTCDate()) + DAY_MS);
  const fromUtc = new Date(toUtc.getTime() - days * DAY_MS);

  try {
    const read = async (extra: { itemIds?: string[]; operations: string[] }) =>
      parseHourRows((await execute(buildFuamDayQuery({ capacityId, fromUtc, toUtc, ...extra }), signal)).rows);

    // Two reads whatever the number of models: the data agents of the capacity, and the interactive reads of all the models.
    const ids = [...new Set(opts.modelIds.map((id) => id.toLowerCase()))];
    const [agentRows, readRows] = await Promise.all([
      read({ operations: [AGENT_OPERATION] }),
      ids.length > 0 ? read({ itemIds: ids, operations: [QUERY_OPERATION, XMLA_OPERATION] }) : Promise.resolve([] as HourRow[]),
    ]);

    const queries: Record<string, Usage> = {};
    const xmla: Record<string, Usage> = {};
    const reads: Record<string, Usage> = {};
    const rows: Record<string, HourRow[]> = {};
    for (const id of ids) {
      rows[id] = readRows.filter((row) => row.itemId.toLowerCase() === id);
      const figures = fuamFigures(rows[id]);
      queries[id] = figures.queries;
      xmla[id] = figures.xmla;
      reads[id] = figures.reads;
    }
    const { agents, agent } = summarizeAgents(agentRows);
    return {
      ok: true,
      history: {
        window: { fromUtc: fromUtc.toISOString(), toUtc: toUtc.toISOString(), days },
        agents: agents.map((a) => ({ ...a, ...fromDays(a) })),
        agent: fromDays(agent),
        queries,
        xmla,
        reads,
        rows,
      },
    };
  } catch (error) {
    return classifyError(error, 'fuam');
  }
}

export async function readCostHistory(opts: {
  /** Where the history is read from. FUAM keeps daily totals; the Capacity Metrics app (not supported by Microsoft) keeps hours. */
  source: BaselineSourceId;
  execute: DaxExecutor;
  /** The capacity whose history is read, in any letter case. */
  capacityId: string;
  /** The semantic models whose DAX queries are wanted. */
  modelIds: string[];
  now: Date;
  days?: number;
  signal?: AbortSignal;
}): Promise<{ ok: true; history: CostHistory } | BaselineFailure> {
  if (opts.source === 'fuam') return readFuamCostHistory(opts);
  const { execute, capacityId, signal } = opts;
  const days = Math.min(Math.max(Math.round(opts.days ?? HISTORY_DAYS), 1), 28);
  const toUtc = new Date(Math.floor(opts.now.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS);
  const fromUtc = new Date(toUtc.getTime() - days * 24 * HOUR_MS);

  try {
    // The model writes its own clock (UTC plus an offset); an answer in UTC is assumed when it cannot say.
    const offset = (await readModelOffset(execute, signal)) ?? 0;
    const read = async (extra: { itemIds?: string[]; operations: string[] }) =>
      parseHourRows((await execute(buildHourQuery({ capacityId, fromUtc, toUtc, modelOffsetHours: offset, ...extra }), signal)).rows, offset);

    // Two reads whatever the number of models: the data agents of the capacity, and the queries of all the models.
    // The costly queries and the operations with no user are read apart, and only given up when they cannot be read.
    const ids = [...new Set(opts.modelIds.map((id) => id.toLowerCase()))];
    const fromDay = firstWholeDay(fromUtc, offset);
    const [agentRows, queryRows, heavyRows, noUserRows] = await Promise.all([
      read({ operations: [AGENT_OPERATION] }),
      ids.length > 0 ? read({ itemIds: ids, operations: [QUERY_OPERATION] }) : Promise.resolve([] as HourRow[]),
      ids.length > 0
        ? readOptional(execute, () => buildHeavyQuery({ capacityId, itemIds: ids, fromUtc, toUtc, modelOffsetHours: offset }), (rows) => parseHeavyRows(rows, offset), HEAVY_TIMEOUT_MS, signal)
        : Promise.resolve(null),
      ids.length > 0
        ? readOptional(execute, () => buildNoUserQuery({ capacityId, itemIds: ids, fromDay }), parseNoUserRows, NO_USER_TIMEOUT_MS, signal)
        : Promise.resolve(null),
    ]);

    const queries: Record<string, Usage> = {};
    for (const id of ids) {
      const usage = summarizeQueries(
        queryRows.filter((row) => row.itemId.toLowerCase() === id),
        withoutUserOf(noUserRows, id, fromDay)
      );
      const listed = heavyRows?.filter((row) => row.itemId === id) ?? [];
      queries[id] = { ...usage, heavy: heavyOf(listed, usage) };
    }
    return {
      ok: true,
      history: {
        window: { fromUtc: fromUtc.toISOString(), toUtc: toUtc.toISOString(), days },
        ...summarizeAgents(agentRows),
        queries,
      },
    };
  } catch (error) {
    return classifyError(error, 'capacity-metrics');
  }
}

/**
 * A read the history can do without, or null when it could not be done in time. It never fails the history: the
 * hourly totals give every figure without it, and the figures that need it say so when it is missing. A caller that
 * cancels (`signal`) ends it too.
 */
async function readOptional<T>(
  execute: DaxExecutor,
  query: () => string,
  parse: (rows: Record<string, unknown>[]) => T,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T | null> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, timeoutMs);
  try {
    return parse((await execute(query(), controller.signal)).rows);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/* ----------------------------------------------------------------------------------------- *
 * From history to a cost per question
 * ----------------------------------------------------------------------------------------- */

export type Sufficiency = 'enough' | 'thin' | 'none';

const sufficiencyOf = (count: number, minimum: number): Sufficiency =>
  count >= minimum ? 'enough' : count > 0 ? 'thin' : 'none';

export interface HeaviestQuery {
  /** CU seconds of one query (`single`), or the average of the queries of the heaviest hour, when only the hours are known. */
  cuSeconds: number;
  /** When it started (UTC). */
  atUtc: string;
  single: boolean;
}

/** What a kind of interactive read (the model's XMLA reads, or all its reads) comes to: the reads that ran, their CU seconds and their average. */
export type ReadFigures = Pick<Usage, 'operations' | 'cuSeconds' | 'mean' | 'outcomes' | 'usersPerDay' | 'days'>;

export interface Calibration {
  agent: {
    sufficiency: Sufficiency;
    /** Mean CU seconds of a billing row (one `AI Query` operation) of the data agents on this capacity: not the cost of a question. Null when there were none. */
    cuSeconds: number | null;
    /** The billing rows (`AI Query` operations) the mean is over. */
    requests: number;
    agents: number;
    /** The lowest and highest mean among agents with a few requests: how much agents differ. Null for fewer than two. */
    range: { min: number; max: number } | null;
  };
  dax: {
    sufficiency: Sufficiency;
    /** Average CU seconds of a query on the model over the window. Null when there were none. */
    mean: number | null;
    /** The queries that ran and someone ran: the ones the average is over (rejected operations and those with no user are not among them). */
    queries: number;
    /** CU seconds of all of them: the average is this over the queries. */
    cuSeconds: number;
    /**
     * What a query costs at the 95th percentile: 95 in 100 queries cost this or less. Null when there were none, or,
     * with FUAM, when there are too few days (`MIN_P95_DAYS`) for it to be more than the costliest day.
     */
    p95: number | null;
    /**
     * The 95th percentile is exact, read off the costly queries the app lists one by one. Otherwise it is an estimate:
     * the hourly table gives the average of each hour, not the cost of each query, so each query is taken at the average
     * of its hour (and no higher than the cheapest costly query, which the 95th percentile is below when they are few).
     * With FUAM, which keeps a total per day, each query is taken at the average of its day (`grain`).
     */
    p95Exact: boolean;
    /** What the history is kept by: the Capacity Metrics app keeps hours (the default), FUAM keeps days. */
    grain?: 'day';
    /** FUAM: the days the figures above are added up from, oldest first. */
    days?: DayFigures[];
    /** The costliest query seen, or failing that the costliest hour. Null when there were none. */
    heaviest: HeaviestQuery | null;
    /** The costly queries the app lists one by one. Null when they could not be read, or there were none. */
    heavy: HeavyQueries | null;
    /** The spell that holds most of the queries, when it costs them very differently from the rest. */
    burst: Burst | null;
    /** The operations with no user that were left out of every figure above, when the daily item history shows some. */
    withoutUser: WithoutUser | null;
    /** How the model's queries ended, when the source says (FUAM): the ones that never started are left out of every figure above. */
    outcomes?: Outcomes;
    /** The most distinct users the source saw in one day on the model's queries. */
    usersPerDay?: number;
    /** The model's XMLA reads, and all its interactive reads (queries and XMLA reads together), when the source keeps them (FUAM). */
    xmla?: ReadFigures;
    reads?: ReadFigures;
    /** FUAM: the days the figures are limited to (the days picked in step 2): how they read, how many, and the admin's clock. Absent: every day of the window. */
    scope?: { label: string; picked: number; offsetHours: number };
  };
}

/** The figures of a kind of read, or nothing when the model had none of it. */
function readFigures(usage: Usage | undefined): ReadFigures | undefined {
  if (!usage || (usage.operations === 0 && (usage.outcomes?.requested ?? 0) === 0)) return undefined;
  return {
    operations: usage.operations,
    cuSeconds: usage.cuSeconds,
    mean: usage.mean,
    ...(usage.outcomes ? { outcomes: usage.outcomes } : {}),
    ...(usage.usersPerDay !== undefined ? { usersPerDay: usage.usersPerDay } : {}),
    ...(usage.days ? { days: usage.days } : {}),
  };
}

export function calibrationFor(history: CostHistory, modelId: string): Calibration {
  const { agent, agents } = history;
  const used = agents.filter((a) => a.operations >= 3 && a.mean !== null);
  const means = used.map((a) => a.mean as number);

  const key = modelId.toLowerCase();
  const queries = history.queries[key];
  const xmla = readFigures(history.xmla?.[key]);
  const reads = readFigures(history.reads?.[key]);
  const hour = queries?.heaviestHour ?? null;
  const heavy = queries?.heavy ?? null;
  let heaviest: HeaviestQuery | null = null;
  if (heavy && (hour === null || heavy.max >= hour.mean)) heaviest = { cuSeconds: heavy.max, atUtc: heavy.maxAtUtc, single: true };
  else if (hour) heaviest = { cuSeconds: hour.mean, atUtc: hour.hourUtc, single: hour.operations === 1 };

  // The 95th percentile: exact when the costly queries reach that far, else each query at its hour's average, never above the cheapest costly query.
  let p95 = queries?.p95 ?? null;
  let p95Exact = false;
  if (p95 !== null && heavy) {
    if (heavy.p95 !== null) {
      p95 = heavy.p95;
      p95Exact = true;
    } else if (heavy.complete && heavy.min < p95) {
      p95 = heavy.min;
    }
  }

  return {
    agent: {
      sufficiency: sufficiencyOf(agent.operations, MIN_AGENT_REQUESTS),
      cuSeconds: agent.mean,
      requests: agent.operations,
      agents: agents.length,
      range: means.length >= 2 ? { min: Math.min(...means), max: Math.max(...means) } : null,
    },
    dax: {
      sufficiency: sufficiencyOf(queries?.operations ?? 0, MIN_QUERIES),
      mean: queries?.mean ?? null,
      queries: queries?.operations ?? 0,
      cuSeconds: queries?.cuSeconds ?? 0,
      p95,
      p95Exact,
      ...(queries?.grain === 'day' ? { grain: 'day' as const } : {}),
      ...(queries?.days ? { days: queries.days } : {}),
      heaviest,
      heavy,
      burst: queries?.burst ?? null,
      withoutUser: queries?.withoutUser ?? null,
      ...(queries?.outcomes ? { outcomes: queries.outcomes } : {}),
      ...(queries?.usersPerDay !== undefined ? { usersPerDay: queries.usersPerDay } : {}),
      ...(xmla ? { xmla } : {}),
      ...(reads ? { reads } : {}),
      ...(history.scope ? { scope: { label: history.scope.label, picked: history.scope.dates.length, offsetHours: history.scope.offsetHours } } : {}),
    },
  };
}

/** Whether the history has enough queries of the model to take their average as its cost. */
export const daxUsable = (dax: Calibration['dax'] | undefined, acceptThin: boolean): dax is Calibration['dax'] & { mean: number } =>
  dax !== undefined && dax.mean !== null && (dax.sufficiency === 'enough' || (acceptThin && dax.sufficiency === 'thin'));

/**
 * Which of the history's figures the plan counts as the cost of a query. The forecast adds up costs, so the
 * average is the expected load; the others show how the answer moves if every query cost that much:
 * - `average`: the average of all the queries that ran (what the Capacity Metrics hours add up to).
 * - `p95`: the cost that 95 in 100 queries do not exceed (with FUAM, which keeps a total per day: the cost on a day
 *   that 95 in 100 queries ran on or below, the 95th percentile of the days' averages).
 * - `heaviest`: the costliest query seen, a worst case in which every question costs that much.
 * - `xmla`: the average of the model's XMLA reads, for AI tools that reach the model through the XMLA endpoint.
 * - `reads`: the average of all its interactive reads, queries and XMLA reads together.
 */
export type CostBasis = 'average' | 'p95' | 'heaviest' | 'xmla' | 'reads';

export const COST_BASES: readonly CostBasis[] = ['average', 'p95', 'heaviest', 'xmla', 'reads'];

/** The cost of a query that a basis gives, or null when the history cannot give it. */
export function costFor(dax: Calibration['dax'], basis: CostBasis): number | null {
  const xmlaEnough = dax.xmla !== undefined && dax.xmla.operations >= MIN_QUERIES;
  switch (basis) {
    case 'average':
      return dax.mean;
    case 'p95':
      return dax.p95;
    case 'heaviest':
      return dax.heaviest?.cuSeconds ?? null;
    case 'xmla':
      return xmlaEnough ? (dax.xmla?.mean ?? null) : null;
    case 'reads':
      return xmlaEnough && dax.reads !== undefined && dax.reads.operations >= MIN_QUERIES ? dax.reads.mean : null;
  }
}

/**
 * The bases a model's history can give, each with its cost per query, in the order the admin sees them: the average,
 * the 95th percentile and the heaviest query. They are different measures of the same queries, so they do not always
 * rise in that order (many near-free queries pull the average down, and a few costly ones pull it up).
 */
export function availableBases(dax: Calibration['dax'] | undefined): { basis: CostBasis; cuSeconds: number }[] {
  if (dax === undefined || dax.mean === null) return [];
  return COST_BASES.flatMap((basis) => {
    const cuSeconds = costFor(dax, basis);
    return cuSeconds === null ? [] : [{ basis, cuSeconds }];
  });
}

/**
 * The cost of a query with what the history measured, by the basis chosen (the average unless said): the forecast
 * adds it up exactly. With too few queries (unless `acceptThin`), or none, the profile keeps the cost of `base`. The
 * data agent's cost is not touched: counting it is the admin's choice.
 */
export function profileFromHistory(
  base: ParametricProfile,
  calibration: Calibration,
  options: { name: string; acceptThin?: boolean; basis?: CostBasis }
): ParametricProfile {
  const { dax } = calibration;
  const usable = daxUsable(dax, options.acceptThin === true);
  const chosen = usable ? costFor(dax, options.basis ?? 'average') ?? dax.mean : null;
  return {
    ...base,
    name: options.name,
    ...(chosen !== null ? daxFromMean(chosen) : {}),
  };
}
