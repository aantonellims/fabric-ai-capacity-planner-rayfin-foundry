/**
 * Fabric capacity facts the planner relies on.
 * Sources (Microsoft Learn):
 *  - Timepoints, smoothing and throttling: /fabric/enterprise/throttling
 *  - Operation types (Data agent "AI query" = Background, DAX = Interactive): /fabric/enterprise/fabric-operations
 *  - Token consumption rates: /fabric/fundamentals/copilot-fabric-consumption
 */

export const TIMEPOINT_SECONDS = 30;
export const TIMEPOINTS_PER_HOUR = 120;
export const TIMEPOINTS_PER_DAY = 2880;

/** Interactive operations are smoothed over a minimum of 5 minutes (10 timepoints). */
export const INTERACTIVE_SMOOTHING_TIMEPOINTS = 10;
/** Background operations are smoothed over 24 hours (2,880 timepoints). */
export const BACKGROUND_SMOOTHING_TIMEPOINTS = TIMEPOINTS_PER_DAY;

/** CU seconds consumed per 1,000 tokens. */
export const TOKEN_CU_SECONDS_PER_1K = {
  input: 100,
  cachedInput: 10,
  output: 400,
} as const;

/** Minutes of future capacity that must be consumed before each throttling stage. */
export const THROTTLE_MINUTES = {
  interactiveDelay: 10,
  interactiveRejection: 60,
  backgroundRejection: 1440,
} as const;

/** The windows the throttling stages look at, in timepoints: the next 10 minutes (delay) and the next 60 (rejection). */
export const DELAY_WINDOW_TIMEPOINTS = (THROTTLE_MINUTES.interactiveDelay * 60) / TIMEPOINT_SECONDS;
export const REJECTION_WINDOW_TIMEPOINTS = (THROTTLE_MINUTES.interactiveRejection * 60) / TIMEPOINT_SECONDS;

/**
 * What an interactive operation has still to spread into the future, as a multiple of what it uses in the
 * timepoint now: smoothed over `n` timepoints, a steady flow has `(n - 1) / 2 x n` of the load still to come, so
 * `(n - 1) / 2` times the use of a timepoint (4.5 for the five minutes). A background operation is smoothed over 24
 * hours, so all of what it uses now is still to come in the next hour.
 */
export const INTERACTIVE_TAIL_TIMEPOINTS = (INTERACTIVE_SMOOTHING_TIMEPOINTS - 1) / 2;

/** The share of an existing load taken to be background when the load is entered by hand and nothing says: half. */
export const DEFAULT_BACKGROUND_SHARE_PCT = 50;

export interface Sku {
  name: string;
  cus: number;
  /** Power BI Premium SKU with the same capacity units, shown as a hint. */
  premium?: string;
}

export const SKUS: readonly Sku[] = [
  { name: 'F2', cus: 2 },
  { name: 'F4', cus: 4 },
  { name: 'F8', cus: 8 },
  { name: 'F16', cus: 16 },
  { name: 'F32', cus: 32 },
  { name: 'F64', cus: 64, premium: 'P1' },
  { name: 'F128', cus: 128, premium: 'P2' },
  { name: 'F256', cus: 256, premium: 'P3' },
  { name: 'F512', cus: 512, premium: 'P4' },
  { name: 'F1024', cus: 1024, premium: 'P5' },
  { name: 'F2048', cus: 2048 },
];

export function getSku(name: string): Sku {
  return SKUS.find((s) => s.name === name) ?? SKUS[5];
}

export function skuLabel(sku: Sku): string {
  return sku.premium ? `${sku.name} (${sku.premium})` : sku.name;
}

/** Hard bounds that keep a runaway input from freezing the browser. */
export const LIMITS = {
  maxDailyQuestions: 2_000_000,
  maxUsers: 1_000_000,
  maxWorkloads: 12,
  maxProfileSamples: 50_000,
} as const;

/**
 * The margin on the AI's CU-seconds, in percent. The default is a judgement: the precision of the averages that live
 * measurements stated was between 10% and 40% (one standard error, 13.5% in the middle), so 25% is about twice a typical
 * one, enough to absorb sampling noise and not a cost that is several times off.
 */
export const AI_MARGIN = { defaultPct: 25, minPct: 0, maxPct: 200 } as const;

/** Total simulated questions a single request may draw before the run count is reduced. */
export const SIMULATION_QUESTION_BUDGET = 3_000_000;
export const MIN_RUNS = 30;
