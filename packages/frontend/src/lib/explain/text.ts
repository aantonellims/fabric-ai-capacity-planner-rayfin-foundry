import { formatInt, formatQueryCu } from '@/lib/planner/format';

/** `1 query`, `873 queries`. */
export const plural = (count: number, one: string, many: string) => `${formatInt(count)} ${count === 1 ? one : many}`;

/** A query costs well under 1 CU-s, and a cheap model a few thousandths: show enough digits not to read as zero. */
export const cuText = (value: number) => `${formatQueryCu(value)} CU-s`;

export const dayText = (utc: string) => new Date(utc).toLocaleDateString('en-US', { day: 'numeric', month: 'short' });

/** A UTC day (`2026-11-12`) as "Nov 12", whatever the clock of the browser. */
export const utcDayText = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** A moment as the monitoring data keeps it, in UTC: "Nov 14, 18:32 UTC". */
export const momentText = (utc: string) =>
  `${new Date(utc).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' })} UTC`;

/** A share as a whole percent, and "<1%" rather than a misleading 0% for a small one. */
export const percent = (share: number) => {
  const value = share * 100;
  return value > 0 && value < 1 ? '<1%' : `${Math.round(value)}%`;
};

/** CU seconds in total: whole numbers for hundreds, one decimal for less, so a total divided by a count still reads right. */
export const totalText = (cuSeconds: number) => (cuSeconds >= 100 ? formatInt(Math.round(cuSeconds)) : Number(cuSeconds.toFixed(1)).toLocaleString('en-US'));

/** A count that may be fractional (2.5 queries a question) without trailing zeros. */
export const countText = (value: number) => Number(value.toFixed(2)).toLocaleString('en-US');
