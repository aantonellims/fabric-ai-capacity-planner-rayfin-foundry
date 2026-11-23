/**
 * What the capacity's own hourly load says about when and how much room there is for AI, in plain sentences.
 * Everything here is read off the 24 hourly values the plan already holds, in the hours the admin works in.
 */
import { formatHour, formatPct } from '@/lib/planner/format';
import type { Baseline, Policy, UsagePattern } from '@/lib/planner/types';

export interface HourRange {
  /** First hour of the range, 0 to 23. */
  from: number;
  /** Last hour of the range, 0 to 23. The range can wrap past midnight. */
  to: number;
}

export interface CapacityPatterns {
  peakPct: number;
  peakHour: number;
  avgPct: number;
  /** CU of the capacity size the percentages refer to, and the ceiling the free CU is counted under. */
  cus: number;
  ceilingPct: number;
  /** The hours around the peak that are nearly as busy. Null when the load is flat all day. */
  busy: HourRange | null;
  /** The quietest stretch, around the lowest hour. Null when no hour is clearly quieter than the rest. */
  quiet: HourRange | null;
  /** CU free under the ceiling at the busiest hour. Negative when the capacity is above it. */
  freeCuAtPeak: number;
  /** The busiest hour of the hours people will ask in, as a share of the capacity. */
  askingPeakPct: number;
  freeCuWhenAsking: number;
  /** The capacity's busiest hour falls in the hours people will ask in. */
  peakInAskingHours: boolean;
  sentences: string[];
}

/** An hour counts as busy when it is at least this share of the peak. */
export const BUSY_SHARE = 0.8;
/** An hour counts as quiet when it is at most this share of the average. */
export const QUIET_SHARE = 0.5;

const wrap = (hour: number) => ((hour % 24) + 24) % 24;

/** The hours around `centre` that pass `keep`, growing one hour at a time in both directions. */
function around(values: number[], centre: number, keep: (value: number) => boolean): HourRange | null {
  if (!keep(values[centre])) return null;
  let from = centre;
  let to = centre;
  for (let step = 0; step < 23; step += 1) {
    const before = wrap(from - 1);
    if (before === to || !keep(values[before])) break;
    from = before;
  }
  for (let step = 0; step < 23; step += 1) {
    const after = wrap(to + 1);
    if (after === from || !keep(values[after])) break;
    to = after;
  }
  return { from, to };
}

const covers = (range: HourRange, hour: number) =>
  range.from <= range.to ? hour >= range.from && hour <= range.to : hour >= range.from || hour <= range.to;

const span = (range: HourRange) => `${formatHour(range.from)} to ${formatHour(wrap(range.to + 1))}`;

export function capacityPatterns(input: {
  baseline: Pick<Baseline, 'hourlyPct' | 'currentSku'>;
  /** CU of the capacity size the percentages refer to. */
  cus: number;
  policy: Pick<Policy, 'ceilingPct'>;
  usage: Pick<UsagePattern, 'startHour' | 'endHour'>;
}): CapacityPatterns {
  const { baseline, cus, policy, usage } = input;
  const hours = baseline.hourlyPct.length === 24 ? baseline.hourlyPct : Array.from({ length: 24 }, () => 0);
  const peakPct = Math.max(...hours);
  const peakHour = hours.indexOf(peakPct);
  const avgPct = hours.reduce((sum, value) => sum + value, 0) / 24;

  const flat = peakPct <= 0 || Math.min(...hours) >= peakPct * BUSY_SHARE;
  const busy = flat ? null : around(hours, peakHour, (value) => value >= peakPct * BUSY_SHARE);
  const lowest = Math.min(...hours);
  const quiet = lowest <= avgPct * QUIET_SHARE ? around(hours, hours.indexOf(lowest), (value) => value <= avgPct * QUIET_SHARE) : null;

  const free = (pct: number) => (cus * (policy.ceilingPct - pct)) / 100;
  // The hours people ask in are [start, end); a range that wraps past midnight is allowed.
  const asking: HourRange = { from: wrap(usage.startHour), to: wrap(usage.endHour - 1) };
  const askingHours = hours.map((value, hour) => ({ value, hour })).filter(({ hour }) => covers(asking, hour));
  const askingPeakPct = askingHours.length > 0 ? Math.max(...askingHours.map(({ value }) => value)) : peakPct;
  // Several hours can tie for the busiest (a flat load): the peak is in the asking hours when one of them reaches it.
  const peakInAskingHours = askingPeakPct >= peakPct;

  const sentences: string[] = [];
  if (peakPct <= 0) {
    sentences.push('The capacity shows no load in the hours read.');
  } else {
    sentences.push(
      busy
        ? `Busiest ${span(busy)}, peaking at ${formatPct(peakPct)} at ${formatHour(peakHour)}.`
        : `Busy all day, peaking at ${formatPct(peakPct)} at ${formatHour(peakHour)}.`
    );
    if (quiet) sentences.push(`Quietest ${span(quiet)}.`);
  }
  const room = free(peakPct);
  sentences.push(
    room >= 0
      ? `At its busiest hour ${baseline.currentSku} has ${room < 10 ? room.toFixed(1) : Math.round(room)} CU free under your ${policy.ceilingPct}% ceiling.`
      : `At its busiest hour ${baseline.currentSku} is already ${Math.abs(room) < 10 ? Math.abs(room).toFixed(1) : Math.round(Math.abs(room))} CU over your ${policy.ceilingPct}% ceiling.`
  );
  const asks = `${formatHour(asking.from)} to ${formatHour(wrap(asking.to + 1))}`;
  sentences.push(
    peakInAskingHours
      ? `People will ask from ${asks}, when the capacity is already at its busiest.`
      : `People will ask from ${asks}, which does not include the capacity's busiest hour (${formatHour(peakHour)}).`
  );

  return {
    peakPct,
    peakHour,
    avgPct,
    cus,
    ceilingPct: policy.ceilingPct,
    busy,
    quiet,
    freeCuAtPeak: room,
    askingPeakPct,
    freeCuWhenAsking: free(askingPeakPct),
    peakInAskingHours,
    sentences,
  };
}
