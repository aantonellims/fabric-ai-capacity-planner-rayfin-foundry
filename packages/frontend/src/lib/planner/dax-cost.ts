/**
 * The cost of a DAX query as the admin thinks of it (an average), and as the simulation holds it (a median and a
 * 95th percentile of a lognormal). The simulation draws every query from that lognormal, so its mean cost is
 * `median * exp(sigma^2 / 2)`: the average shown to the admin is exactly what the forecast adds up.
 *
 * What the Capacity Metrics app records is a count and a total per hour, so an average is the one figure it
 * measures exactly. Its spread is not seen, which is why a measured average gets a fixed tail (`DAX_TAIL`).
 */
import { sigmaFromMedianP95 } from './rng';

/** How many times the median a query at the 95th percentile costs, when only an average is known. */
export const DAX_TAIL = 10;

/**
 * The extra cost row-level security is planned with when the admin says it applies and gives no figure of their
 * own. There is no published figure: the filters of a role join the tables they touch into every query, and
 * what that costs depends on the filter, the size of the table and the cache a user's queries can reuse
 * (https://www.sqlbi.com/articles/security-cost-in-analysis-services-tabular/). It is an assumption to adjust.
 */
export const DEFAULT_RLS_EXTRA_PCT = 25;
/** The most extra cost the planner accepts for row-level security: it is a few times a query at most. */
export const MAX_RLS_EXTRA_PCT = 500;

/** How many times the measured cost a query is planned at, with the extra cost of row-level security. */
export const rlsFactor = (rlsExtraPct: number | undefined): number =>
  1 + Math.min(Math.max(Number.isFinite(rlsExtraPct) ? (rlsExtraPct as number) : 0, 0), MAX_RLS_EXTRA_PCT) / 100;

const round6 = (value: number) => Math.round(value * 1e6) / 1e6;

/** Average CU seconds of one query that has the given median and 95th percentile. */
export function daxMean(median: number, p95: number): number {
  if (!(median > 0)) return 0;
  const sigma = sigmaFromMedianP95(median, p95);
  return median * Math.exp((sigma * sigma) / 2);
}

/** The median and 95th percentile of a query that costs `mean` CU seconds on average, with a tail of `tail`. */
export function daxFromMean(mean: number, tail: number = DAX_TAIL): { daxCuMedian: number; daxCuP95: number } {
  const average = Math.max(mean, 0);
  const sigma = sigmaFromMedianP95(1, tail);
  const median = average / Math.exp((sigma * sigma) / 2);
  return { daxCuMedian: round6(median), daxCuP95: round6(median * tail) };
}
