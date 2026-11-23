import type { BaselineSourceId } from './types';

/** A calendar day in UTC. */
export interface UtcDay {
  year: number;
  month: number;
  day: number;
}

export function utcDayOf(ms: number): UtcDay {
  const date = new Date(ms);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

export function dayKey(day: UtcDay): string {
  const pad = (value: number, width: number) => String(value).padStart(width, '0');
  return `${pad(day.year, 4)}-${pad(day.month, 2)}-${pad(day.day, 2)}`;
}

/** Capacity ids are GUIDs. Anything else is refused before it reaches a query. */
export function isCapacityId(value: string): boolean {
  return /^[0-9A-Za-z-]{8,64}$/.test(value);
}

function literal(text: string): string {
  return `"${text.replace(/"/g, '""')}"`;
}

function dateOf(day: UtcDay): string {
  return `DATE(${day.year}, ${day.month}, ${day.day})`;
}

/**
 * FUAM keeps ids in upper case in a Direct Lake table, where text comparison is case sensitive. The
 * Fabric REST API returns lower case, so both spellings are accepted.
 */
function fuamIds(capacityId: string): string {
  const spellings = [...new Set([capacityId.toUpperCase(), capacityId.toLowerCase()])];
  return `{ ${spellings.map(literal).join(', ')} }`;
}

const FUAM = 'capacity_metrics_by_timepoint';

/** The capacity list: the model's own dimension table, all columns, parsed by name. */
export function capacitiesQuery(source: BaselineSourceId): string {
  return source === 'fuam' ? 'EVALUATE capacities' : 'EVALUATE Capacities';
}

/** FUAM: the newest timepoint stored for one capacity. One row, `[newest]`, blank when there is none. */
export function newestTimepointQuery(capacityId: string): string {
  return [
    'EVALUATE',
    'ROW(',
    '  "newest",',
    `  CALCULATE(MAX(${FUAM}[TimePoint]), ${FUAM}[CapacityId] IN ${fuamIds(capacityId)})`,
    ')',
  ].join('\n');
}

/**
 * Capacity Metrics model: the UTC offset it was set up with (its `UTC_offset` parameter), which its times
 * follow: the model's clock is UTC plus this offset. It sits in a hidden Import table, so this answers even
 * when the DirectQuery tables cannot. One row, one text column such as "0", "2" or "5.5".
 */
export function modelOffsetQuery(): string {
  return "EVALUATE 'Selected UTC Offset'";
}

/** A moment as a DAX date-time, read off the calendar fields of `ms` (so the caller shifts it to the model's clock). */
function clockLiteral(ms: number): string {
  const at = new Date(ms);
  return `DATE(${at.getUTCFullYear()}, ${at.getUTCMonth() + 1}, ${at.getUTCDate()}) + TIME(${at.getUTCHours()}, ${at.getUTCMinutes()}, 0)`;
}

/**
 * Capacity Metrics model: when its calendar tables end. They are Import tables, so this answers even
 * when the DirectQuery tables cannot. A model that was not refreshed has no timepoints for today.
 */
export function modelCalendarQuery(): string {
  return ['EVALUATE', 'ROW(', '  "lastDate", MAX(Dates[Date]),', '  "lastTimepoint", MAX(Timepoints[Timepoint])', ')'].join(
    '\n'
  );
}

/**
 * One UTC day of 30-second timepoints for one capacity, as fractions of the SKU (1 = 100%).
 * Both models return the same aliases: Timepoint, bg, int, cu, delay (FUAM adds rej and bgRej).
 *
 * capacity-metrics: `MPARAMETER 'CapacitiesList'` selects the capacity; timepoints with no usage are omitted.
 * Run against the live model on 2026-11-14 (app version 1044): it returns the capacity's timepoints, and over a
 * whole day the sum of (bg + int) x cu matches the model's hourly CU seconds to within about 1%.
 * The model answers on its own clock, UTC plus `modelOffsetHours`, so a UTC day is a span of that clock.
 * FUAM stores UTC and ignores the offset.
 */
export function dayQuery(source: BaselineSourceId, capacityId: string, day: UtcDay, modelOffsetHours = 0): string {
  if (source === 'fuam') {
    const start = dateOf(day);
    const end = dateOf(utcDayOf(Date.UTC(day.year, day.month - 1, day.day + 1)));
    return [
      'EVALUATE',
      'SELECTCOLUMNS(',
      '  FILTER(',
      `    ${FUAM},`,
      `    ${FUAM}[CapacityId] IN ${fuamIds(capacityId)}`,
      `      && ${FUAM}[TimePoint] >= ${start}`,
      `      && ${FUAM}[TimePoint] < ${end}`,
      '  ),',
      `  "Timepoint", ${FUAM}[TimePoint],`,
      `  "bg", ${FUAM}[BackgroundPercentage],`,
      `  "int", ${FUAM}[InteractivePercentage],`,
      `  "cu", ${FUAM}[SKUCUByTimePoint],`,
      `  "delay", ${FUAM}[InteractiveDelayPercentage],`,
      `  "rej", ${FUAM}[InteractiveRejectionPercentage],`,
      `  "bgRej", ${FUAM}[BackgroundRejectionPercentage]`,
      ')',
    ].join('\n');
  }

  // With the model on UTC its own date column does the job; on another clock the UTC day is a span of it.
  const offsetMs = Math.round(modelOffsetHours * 60) * 60_000;
  const dayStartMs = Date.UTC(day.year, day.month - 1, day.day);
  const inDay =
    offsetMs === 0
      ? `Timepoints[Date] = ${dateOf(day)}`
      : `Timepoints[Timepoint] >= ${clockLiteral(dayStartMs + offsetMs)} && Timepoints[Timepoint] < ${clockLiteral(dayStartMs + 86_400_000 + offsetMs)}`;

  // The model stores ids in upper case and feeds the parameter from that column.
  return [
    'DEFINE',
    `  MPARAMETER 'CapacitiesList' = { ${literal(capacityId.toUpperCase())} }`,
    'EVALUATE',
    '  SUMMARIZECOLUMNS(',
    '    Timepoints[Timepoint],',
    `    FILTER(Timepoints, ${inDay}),`,
    '    "bg", [Background billable CU %],',
    '    "int", [Interactive billable CU %],',
    '    "cu", [SKU CU by timepoint],',
    '    "delay", [Dynamic interactive delay %]',
    '  )',
  ].join('\n');
}
